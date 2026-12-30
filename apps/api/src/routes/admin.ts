import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	ACCOUNT_LIMIT_MODES,
	BRAKE_MODES,
	getSignInProtectionEnvOverrides,
	getStoredSignInProtection,
	setSignInProtection,
	VERIFICATION_MODES,
} from "@/auth/sign-in-protection-settings.js";
import { getReservedSignupDomains } from "@/auth/signup-domain-guard.js";
import {
	cancelOrganizationSubscriptions,
	getCancelledOrganizationPlanState,
	isTerminalSubscriptionError,
} from "@/lib/account-deletion.js";
import { approveHighRiskUser } from "@/lib/account-risk.js";
import {
	modelBreakdownKey,
	topMappingByCost,
	modelBreakdownSql,
} from "@/lib/admin-model-breakdown.js";
import {
	ADMIN_REFUND_REASONS,
	computeAdminRefundability,
	describeTransaction,
	executeAdminRefund,
	loadRefundOriginals,
	sumRefundsByTransaction,
} from "@/lib/admin-refund.js";
import { latestApprovalChange } from "@/lib/airside-approval-records.js";
import {
	type AdminAuditReport,
	adminAuditReportsByClaim,
	adminAuditReportSchema,
} from "@/lib/airside-audit-reports.js";
import { effectiveClaimKind } from "@/lib/airside-profile.js";
import {
	contentFilterProviderEditsSchema,
	getContentFilterSettings,
	getEuContentFilterSettings,
	listContentFilterProviders,
	setContentFilterSettings,
	setEuContentFilterSettings,
} from "@/lib/content-filter-settings.js";
import { resetLowBalanceBaseline } from "@/lib/credit-alerts.js";
import {
	CREDIT_PURCHASE_BLOCK_SETTING_ID,
	isCreditPurchaseBlockEnabled,
	isCreditPurchaseBlockForcedByEnv,
} from "@/lib/credit-purchase-guard.js";
import { RESEND_SENT_REF } from "@/lib/crm-integrations.js";
import {
	CONTACT_ADDRESS,
	logCrmMail,
	noteUnconfirmedMail,
	notRecorded,
	sendCrmMail,
	SENT_NOT_LOGGED,
	sharedMailbox,
} from "@/lib/crm-mail.js";
import {
	EnterpriseSeatLimitError,
	withEnterpriseSeatsForPromotion,
} from "@/lib/enterprise-seats.js";
import {
	buildErrorMessageMatchExpr,
	buildIgnoredErrorMatchExpr,
	buildIgnoredErrorsClause,
	buildIncidentErrorScopeClause,
	buildUnstableErrorScopeClause,
	errorScopeSchema,
	listIgnoredErrorMatchers,
} from "@/lib/error-filters.js";
import { isDefiniteRejection } from "@/lib/growth-mail.js";
import { buildLogErrorFilter } from "@/lib/log-error-filter.js";
import { errorClass, withoutAddresses } from "@/lib/log-safe.js";
import {
	mappingErrorShapesSchema,
	mappingErrorWindowSchema,
	notRetriedClause,
	platformOnlyClause,
	byokClauseFor,
	queryMappingErrorShapes,
	buildErrorTimeline,
	errorTimelineSchema,
	resolveMappingErrorWindow,
} from "@/lib/mapping-error-shapes.js";
import { deleteMemberRemovals } from "@/lib/member-removals.js";
import { modeSplitFields } from "@/lib/mode-split.js";
import {
	getModelErrorRateAlertsSettings,
	setModelErrorRateAlertsSettings,
} from "@/lib/model-error-rate-alerts.js";
import {
	describeUnblock,
	requireBlockDetails,
	unblockOrganization,
} from "@/lib/organization-blocks.js";
import { buildOrganizationSearchFilter } from "@/lib/organization-search.js";
import {
	getOrganizationTimeseries,
	organizationTimeseriesQuery,
	organizationTimeseriesSchema,
} from "@/lib/organization-timeseries.js";
import {
	draftShownFromToken,
	enforceSendGuard,
	growthProspectsFor,
	issueDraftToken,
	resolveOutreachAccounts,
	sendGuardFields,
	withOutreachLock,
} from "@/lib/outreach-guard.js";
import { managedProviderKeyName } from "@/lib/provider-key-label.js";
import { PG_INTEGER_MAX } from "@/lib/provider-key-rate-limits.js";
import { parseReferralBonusPercent } from "@/lib/referral-bonus.js";
import { deleteResendContact } from "@/lib/resend-contacts.js";
import {
	getBucketUnitForWindow,
	getTokenWindowStartDate,
	tokenWindowSchema,
} from "@/lib/stats-window.js";
import {
	getSystemBannerSetting,
	setSystemBannerSetting,
} from "@/lib/system-banner.js";
import {
	getForcedThreeDSecureMode,
	getThreeDSecureEnvOverride,
	setForcedThreeDSecureMode,
} from "@/lib/three-d-secure.js";
import { canVerifyEmails } from "@/lib/unverified-account-gate.js";
import {
	countUserOrganizations,
	resolveUserOrganizationLimit,
} from "@/lib/user-organization-limit.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { getStripe } from "@/routes/payments.js";
import {
	getBlockedSignupCountries,
	normalizeCountryCodes,
	setBlockedSignupCountries,
} from "@/utils/country-blocking.js";
import { createRoute } from "@/utils/create-route.js";
import {
	CHAT_PLAN_TX_TYPES,
	DEV_PLAN_SUBSCRIPTION_TX_TYPES,
	DEV_PLAN_TX_TYPES,
	firstRowPerInvoiceFilter,
	LEGACY_DEV_PLAN_TX_TYPES,
	notEndUserNonRevenueFilter,
	notEndUserWalletFilter,
	notPlanFilter,
	notRefundFilter,
	paidTransactionFilter,
	refundsCountedTopupFilter,
} from "@/utils/devpass-filter.js";
import {
	blockedEmailDomainSchema,
	getBlockedSignupEmailDomains,
	setBlockedSignupEmailDomains,
} from "@/utils/email-domain-blocking.js";
import { withTimeout } from "@/utils/email.js";
import {
	HOURLY_BUCKET_THRESHOLD_MINUTES,
	fillIdleHistory,
	floorToHourStart,
	isHourlyRange,
	pickMappingHistoryTable,
	pickModelHistoryTable,
} from "@/utils/history-window.js";
import {
	buildInvoiceDataForTransaction,
	generateAndEmailInvoice,
} from "@/utils/invoice.js";
import { resolveInvoiceBillingDetails } from "@/utils/plan-billing.js";
import { scrubMessagesBase64 } from "@/utils/scrub-messages-base64.js";

import { getOrgTierQualifyingSpendUsd } from "@llmgateway/actions";
import { corporateDomain } from "@llmgateway/actions/crm";
import { logAuditEvent } from "@llmgateway/audit";
import { publishCreditChanges } from "@llmgateway/cache";
import {
	aliasedTable,
	and,
	type AnyColumn,
	asc,
	avgEffectiveTtftSql,
	cdb,
	computeAirsideAdjustment,
	countMappingHistoryOnce,
	db,
	desc,
	effectiveTtftTotals,
	eq,
	gte,
	inArray,
	invalidateOrganizationsCache,
	isEmailSuppressed,
	isNotNull,
	isNull,
	lt,
	lte,
	ne,
	notInArray,
	or,
	REMOVED_PROVIDER_KEY_STATUSES,
	sql,
	type SQL,
	type SQLWrapper,
	tables,
	projectHourlyStats,
	projectHourlyModelStats,
	projectHourlySourceStats,
	globalModelStats,
	globalHourlyModelStats,
	globalHourlySourceStats,
	globalHourlyProviderKeyModelStats,
	globalProviderKeyModelStats,
	globalSourceStats,
	rootModelIdSql,
	REFUND_TRANSACTION_TYPES,
	DISCOUNT_EXCLUDABLE_COST_TYPES,
	type DiscountExcludableCostType,
	lockOrganizationBlocks,
	ORGANIZATION_BLOCK_CATEGORIES,
	ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH,
	type OrganizationBlockDetails,
	recordOrganizationBlock,
	retainSessionAddresses,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	expandAllProviderRegions,
	models,
	providers,
} from "@llmgateway/models";
import {
	CHAT_PLAN_PRICES,
	DEV_PLAN_PRICES,
	type DevPlanTier,
	getDevPlanPremiumWeeklyLimit,
	getIncludedResetPassesRemaining,
	MAX_BULK_BLOCK_ORGANIZATIONS,
	MIN_BULK_BLOCK_SEARCH_LENGTH,
	CONTENT_FILTER_CLASSIFIERS,
	CONTENT_FILTER_FALLBACK_MODES,
	CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS,
	CONTENT_FILTER_BLOCK_GROUPS,
	CONTENT_FILTER_INTERNAL_SCOPES,
	CHILD_SAFETY_MIN_THRESHOLD,
	childSafetyReviewSettingsSchema,
	contentFilterSettingsSchema,
	lowTrustSexualImagesSettingsSchema,
	euContentFilterSettingsInputSchema,
	imageSafetySettingsSchema,
	videoSafetySettingsSchema,
	DAILY_VERIFICATION_CATALOGUE_SETTING_ID,
	getOrgContentFilterTier,
	getOrgSpendTier,
	getPlanClass,
	isValidSystemBannerLink,
	LOG_ERROR_TYPES,
	modelErrorRateAlertsSettingsSchema,
	RESPONSES_ARCHIVE_SETTING_ID,
	MODERATION_MODEL_ID,
	MODERATION_PROVIDER_ID,
	parseUsedModel,
	resolveTrustTierOverride,
	SYSTEM_BANNER_SEVERITIES,
} from "@llmgateway/shared";
import {
	ACCOUNT_BLOCK_REASONS,
	type AccountBlockReason,
} from "@llmgateway/shared/account-block";
import { AIRSIDE_BILLING_MODES } from "@llmgateway/shared/airside-billing";
import {
	getResendClient,
	fromEmail,
	replyToEmail,
} from "@llmgateway/shared/email";
import {
	buildUnsubscribeHeaders,
	renderFooterText,
	signUnsubscribeToken,
} from "@llmgateway/shared/email-unsubscribe";
import {
	ENTERPRISE_FEATURES,
	normalizeEnterpriseFeatures,
} from "@llmgateway/shared/enterprise-features";
import {
	UNVERIFIED_ACTION_MODES,
	UNVERIFIED_KEY_MODES,
} from "@llmgateway/shared/unverified-accounts";

import type { ServerTypes } from "@/vars.js";
import type { ContentFilterSettings, SystemBanner } from "@llmgateway/shared";

function escapeHtml(text: string): string {
	const htmlEscapeMap: Record<string, string> = {
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#x27;",
	};
	return text.replace(/[&<>"']/g, (char) => htmlEscapeMap[char] || char);
}

/**
 * One owner row per organization, for joining onto organization listings.
 * An organization can have several members with the `owner` role, so joining
 * the membership rows directly would emit the organization once per owner.
 * Ranks by membership age so the founding owner wins, keyed by user id to stay
 * deterministic when two memberships share a timestamp.
 */
function buildOrganizationOwnerSubquery(organizationIds?: string[]) {
	const ranked = db
		.select({
			organizationId: tables.userOrganization.organizationId,
			userId: tables.user.id,
			userName: tables.user.name,
			userEmail: tables.user.email,
			userUsername: tables.user.username,
			rowNumber:
				sql<number>`ROW_NUMBER() OVER (PARTITION BY ${tables.userOrganization.organizationId} ORDER BY ${tables.userOrganization.createdAt} ASC, ${tables.user.id} ASC)`.as(
					"owner_row_number",
				),
		})
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.userOrganization.userId, tables.user.id))
		.where(
			and(
				eq(tables.userOrganization.role, "owner"),
				organizationIds
					? inArray(tables.userOrganization.organizationId, organizationIds)
					: undefined,
			),
		)
		.as("owner_ranked");

	return db
		.select({
			organizationId: ranked.organizationId,
			userId: ranked.userId,
			userName: ranked.userName,
			userEmail: ranked.userEmail,
			userUsername: ranked.userUsername,
		})
		.from(ranked)
		.where(eq(ranked.rowNumber, 1))
		.as("owner_sub");
}

export const admin = new OpenAPIHono<ServerTypes>();

admin.use("/*", adminMiddleware);

// Token counts split by billed token type, plus the cost each type accounts for.
// Spliced into every admin stats payload so the dashboard can explain a cost
// figure rather than only showing the lump sum. The four costs are slices of
// the row's total cost and do not have to add up to it: per-request, image,
// audio and video charges live outside this breakdown.
const tokenBreakdownShape = {
	inputTokens: z.number(),
	cachedTokens: z.number(),
	cacheWriteTokens: z.number(),
	outputTokens: z.number(),
	inputCost: z.number(),
	cachedInputCost: z.number(),
	cacheWriteInputCost: z.number(),
	outputCost: z.number(),
};

interface TokenBreakdown {
	inputTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	inputCost: number;
	cachedInputCost: number;
	cacheWriteInputCost: number;
	outputCost: number;
}

const EMPTY_TOKEN_BREAKDOWN: TokenBreakdown = {
	inputTokens: 0,
	cachedTokens: 0,
	cacheWriteTokens: 0,
	outputTokens: 0,
	inputCost: 0,
	cachedInputCost: 0,
	cacheWriteInputCost: 0,
	outputCost: 0,
};

// The history tables all expose the same eight breakdown columns, so both the
// per-row select list and the mapping back onto the API shape are shared.
function tokenBreakdownSums(table: {
	totalInputTokens: AnyColumn;
	totalCachedTokens: AnyColumn;
	totalCacheWriteTokens: AnyColumn;
	totalOutputTokens: AnyColumn;
	totalInputCost: AnyColumn;
	totalCachedInputCost: AnyColumn;
	totalCacheWriteInputCost: AnyColumn;
	totalOutputCost: AnyColumn;
}) {
	return {
		inputTokens:
			sql<number>`COALESCE(SUM(CAST(${table.totalInputTokens} AS NUMERIC)), 0)`.as(
				"input_tokens",
			),
		cachedTokens:
			sql<number>`COALESCE(SUM(CAST(${table.totalCachedTokens} AS NUMERIC)), 0)`.as(
				"cached_tokens",
			),
		cacheWriteTokens:
			sql<number>`COALESCE(SUM(CAST(${table.totalCacheWriteTokens} AS NUMERIC)), 0)`.as(
				"cache_write_tokens",
			),
		outputTokens:
			sql<number>`COALESCE(SUM(CAST(${table.totalOutputTokens} AS NUMERIC)), 0)`.as(
				"output_tokens",
			),
		inputCost:
			sql<number>`COALESCE(SUM(cast(${table.totalInputCost} as double precision)), 0)`.as(
				"input_cost",
			),
		cachedInputCost:
			sql<number>`COALESCE(SUM(cast(${table.totalCachedInputCost} as double precision)), 0)`.as(
				"cached_input_cost",
			),
		cacheWriteInputCost:
			sql<number>`COALESCE(SUM(cast(${table.totalCacheWriteInputCost} as double precision)), 0)`.as(
				"cache_write_input_cost",
			),
		outputCost:
			sql<number>`COALESCE(SUM(cast(${table.totalOutputCost} as double precision)), 0)`.as(
				"output_cost",
			),
	};
}

// Re-select the breakdown out of a stats subquery that was left-joined onto a
// catalogue table, so mappings with no traffic in the window come back as zeroes
// instead of nulls.
function tokenBreakdownFromSub(sub: Record<keyof TokenBreakdown, SQLWrapper>) {
	return {
		inputTokens: sql<number>`COALESCE(${sub.inputTokens}, 0)`.as(
			"input_tokens",
		),
		cachedTokens: sql<number>`COALESCE(${sub.cachedTokens}, 0)`.as(
			"cached_tokens",
		),
		cacheWriteTokens: sql<number>`COALESCE(${sub.cacheWriteTokens}, 0)`.as(
			"cache_write_tokens",
		),
		outputTokens: sql<number>`COALESCE(${sub.outputTokens}, 0)`.as(
			"output_tokens",
		),
		inputCost: sql<number>`COALESCE(${sub.inputCost}, 0)`.as("input_cost"),
		cachedInputCost: sql<number>`COALESCE(${sub.cachedInputCost}, 0)`.as(
			"cached_input_cost",
		),
		cacheWriteInputCost:
			sql<number>`COALESCE(${sub.cacheWriteInputCost}, 0)`.as(
				"cache_write_input_cost",
			),
		outputCost: sql<number>`COALESCE(${sub.outputCost}, 0)`.as("output_cost"),
	};
}

// Same subquery, but rolled up across every joined row for the page-level totals.
function tokenBreakdownSubTotals(
	sub: Record<keyof TokenBreakdown, SQLWrapper>,
) {
	return {
		inputTokens:
			sql<number>`COALESCE(SUM(COALESCE(${sub.inputTokens}, 0)), 0)`.as(
				"input_tokens",
			),
		cachedTokens:
			sql<number>`COALESCE(SUM(COALESCE(${sub.cachedTokens}, 0)), 0)`.as(
				"cached_tokens",
			),
		cacheWriteTokens:
			sql<number>`COALESCE(SUM(COALESCE(${sub.cacheWriteTokens}, 0)), 0)`.as(
				"cache_write_tokens",
			),
		outputTokens:
			sql<number>`COALESCE(SUM(COALESCE(${sub.outputTokens}, 0)), 0)`.as(
				"output_tokens",
			),
		inputCost:
			sql<number>`COALESCE(SUM(COALESCE(cast(${sub.inputCost} as double precision), 0)), 0)`.as(
				"input_cost",
			),
		cachedInputCost:
			sql<number>`COALESCE(SUM(COALESCE(cast(${sub.cachedInputCost} as double precision), 0)), 0)`.as(
				"cached_input_cost",
			),
		cacheWriteInputCost:
			sql<number>`COALESCE(SUM(COALESCE(cast(${sub.cacheWriteInputCost} as double precision), 0)), 0)`.as(
				"cache_write_input_cost",
			),
		outputCost:
			sql<number>`COALESCE(SUM(COALESCE(cast(${sub.outputCost} as double precision), 0)), 0)`.as(
				"output_cost",
			),
	};
}

function toTokenBreakdown(
	row: Partial<Record<keyof TokenBreakdown, unknown>> | undefined,
): TokenBreakdown {
	return {
		inputTokens: Number(row?.inputTokens ?? 0),
		cachedTokens: Number(row?.cachedTokens ?? 0),
		cacheWriteTokens: Number(row?.cacheWriteTokens ?? 0),
		outputTokens: Number(row?.outputTokens ?? 0),
		inputCost: Number(row?.inputCost ?? 0),
		cachedInputCost: Number(row?.cachedInputCost ?? 0),
		cacheWriteInputCost: Number(row?.cacheWriteInputCost ?? 0),
		outputCost: Number(row?.outputCost ?? 0),
	};
}

function addTokenBreakdown(
	target: TokenBreakdown,
	row: Partial<Record<keyof TokenBreakdown, unknown>>,
): void {
	const value = toTokenBreakdown(row);
	target.inputTokens += value.inputTokens;
	target.cachedTokens += value.cachedTokens;
	target.cacheWriteTokens += value.cacheWriteTokens;
	target.outputTokens += value.outputTokens;
	target.inputCost += value.inputCost;
	target.cachedInputCost += value.cachedInputCost;
	target.cacheWriteInputCost += value.cacheWriteInputCost;
	target.outputCost += value.outputCost;
}

const adminMetricsSchema = z.object({
	totalSignups: z.number(),
	verifiedUsers: z.number(),
	payingCustomers: z.number(),
	totalRevenue: z.number(),
	totalProcessed: z.number(),
	totalOrganizations: z.number(),
	totalToppedUp: z.number(),
	// Gifted credits inside totalToppedUp. Narrower than totalGiftedCredits,
	// which also counts end-user wallet gifts.
	totalToppedUpGifted: z.number(),
	totalSpent: z.number(),
	// Credits-vs-BYOK split of totalSpent. totalSpent stays blended; BYOK
	// ("api-keys") usage is provider list price paid by the customer's own key,
	// not revenue-relevant spend.
	totalCreditsSpent: z.number(),
	totalApiKeysSpent: z.number(),
	// Spend actually debited from credit balances: credits-mode cost plus BYOK
	// rows' data-storage cost. totalToppedUp minus this is the balance.
	totalDebitedSpend: z.number(),
	unusedCredits: z.number(),
	// unusedCredits with gifted credits taken out of the topped-up base, i.e.
	// purchased credits not yet spent, assuming spend drains purchases first.
	unusedCreditsExcludingGifts: z.number(),
	overage: z.number(),
	totalGiftedCredits: z.number(),
	totalBonusCredits: z.number(),
	// Gross dollars refunded (platform fee included) and, separately, the credit
	// value clawed back. Net credit revenue is `totalRevenue -
	// totalRefundedCredits`; subtracting `totalRefunds` from it would mix a gross
	// figure into a post-fee one.
	totalRefunds: z.number(),
	totalRefundedCredits: z.number(),
	// Gross revenue across all products (Stripe `amount`, i.e. before Stripe
	// fees; refunds not netted out), split by product.
	grossRevenue: z.number(),
	grossCreditsRevenue: z.number(),
	// LLM SDK end-user wallet top-ups. Already included in
	// `grossCreditsRevenue` — reported separately so SDK monetization is
	// visible, never added to `grossRevenue` again.
	grossSdkPaymentsRevenue: z.number(),
	grossDevpassRevenue: z.number(),
	// PAYG overflow top-ups purchased by DevPass orgs. Same `credit_topup`
	// transaction type as the Credits split, attributed separately so DevPass
	// overflow monetization is visible instead of blending into PAYG credits.
	grossDevpassTopupsRevenue: z.number(),
	grossResetPassRevenue: z.number(),
	grossChatPlansRevenue: z.number(),
	grossProSubscriptionsRevenue: z.number(),
	// Credits paid for outside Stripe (wire, crypto, …) and credited manually by
	// an administrator. Real revenue, just settled on another channel.
	grossManualPaymentsRevenue: z.number(),
	// Negotiated enterprise revenue recorded by an administrator. These rows do
	// not grant credits and are kept separate from manual credit payments.
	grossEnterpriseDealsRevenue: z.number(),
	// Listing fees paid by providers (Airside carriers and the retired
	// listing-request form), from `provider_listing_payment`.
	grossProviderListingRevenue: z.number(),
	// Gateway margin accrued on Airside-carrier traffic (credits mode), summed
	// from the daily global rollups. A profit share inside credits spend, so it
	// is reported alongside — not added to — the grossRevenue splits.
	airsideMarginProfit: z.number(),
	airsideMarginByCarrier: z.array(
		z.object({
			providerId: z.string(),
			companyName: z.string(),
			amount: z.number(),
		}),
	),
});

const timeseriesRangeSchema = z.enum(["7d", "30d", "90d", "365d", "all"]);

const timeseriesDataPointSchema = z.object({
	date: z.string(),
	signups: z.number(),
	paidCustomers: z.number(),
	revenue: z.number(),
	processed: z.number(),
	// Gross dollars refunded, and the credit value clawed back — `net` uses the
	// latter so it stays on the same post-fee basis as `revenue`.
	refunds: z.number(),
	refundedCredits: z.number(),
	net: z.number(),
	// DevPass plan revenue (gross Stripe amount, deduplicated per invoice) and
	// net (after refunds), cumulative like the credits series above.
	devpassRevenue: z.number(),
	devpassRefunds: z.number(),
	devpassNet: z.number(),
	// Enterprise deal revenue is recorded gross and has no credit amount attached.
	enterpriseRevenue: z.number(),
	// Per-day (non-cumulative) values. The cumulative series above start from a
	// pre-range baseline, so clients cannot derive day-one deltas themselves.
	dailySignups: z.number(),
	dailyPaidCustomers: z.number(),
	dailyNet: z.number(),
	dailyDevpassNet: z.number(),
	dailyEnterpriseRevenue: z.number(),
});

const adminTimeseriesSchema = z.object({
	range: timeseriesRangeSchema,
	data: z.array(timeseriesDataPointSchema),
	totals: z.object({
		signups: z.number(),
		paidCustomers: z.number(),
		revenue: z.number(),
		processed: z.number(),
		refunds: z.number(),
		refundedCredits: z.number(),
		net: z.number(),
		devpassRevenue: z.number(),
		devpassRefunds: z.number(),
		devpassNet: z.number(),
		enterpriseRevenue: z.number(),
	}),
});

const organizationSchema = z.object({
	id: z.string(),
	name: z.string(),
	billingEmail: z.string(),
	kind: z.enum(["default", "chat", "devpass"]),
	plan: z.string(),
	devPlan: z.string(),
	// Plan term window. Enterprise contracts are booked by hand, so both dates
	// are admin-set; null = open-ended.
	planExpiresAt: z.string().nullable().optional(),
	planStartedAt: z.string().nullable().optional(),
	// Enterprise trial window; an active trial takes precedence over the plan
	// term when deciding which countdown to show.
	isTrialActive: z.boolean().optional(),
	trialStartDate: z.string().nullable().optional(),
	trialEndDate: z.string().nullable().optional(),
	// Manual seat-limit override; null = use the plan default.
	seats: z.number().int().nullable().optional(),
	// Manual API-key-limit override; null = use the plan default.
	apiKeyLimit: z.number().int().nullable().optional(),
	// Manual project-limit override; null = use the plan default.
	projectLimit: z.number().int().nullable().optional(),
	// Enterprise features granted on the hosted service; null = none.
	enterpriseFeatures: z.array(z.string()).nullable().optional(),
	credits: z.string(),
	totalCreditsAllTime: z.string().optional(),
	// All-time DevPass + Chat Plan subscription payments, net of refunds.
	totalSubscriptionValue: z.string().optional(),
	totalSpent: z.string().optional(),
	totalCreditsSpent: z.string().optional(),
	totalApiKeysSpent: z.string().optional(),
	totalRequests: z.number().optional(),
	totalTokens: z.number().optional(),
	createdAt: z.string(),
	status: z.string().nullable(),
	// Flagged as high risk by the abuse-IP check at sign-up or email
	// verification: no credit purchases and no inference until an admin
	// activates the account under "Flagged Accounts".
	riskFlagged: z.boolean().optional(),
	// Legal hold end after a child-safety report; past or null = no hold.
	legalHoldUntil: z.string().nullable().optional(),
	referralBonusEnabled: z.boolean().optional(),
	referralBonusPercent: z.number().optional(),
	referralUnlocked: z.boolean().optional(),
	dataStreamsEnabled: z.boolean().optional(),
	bloodGatewayEnabled: z.boolean().optional(),
	requestLogExportEnabled: z.boolean().optional(),
	ownerUserId: z.string().nullable().optional(),
	ownerName: z.string().nullable().optional(),
	ownerEmail: z.string().nullable().optional(),
});

const organizationsListSchema = z.object({
	organizations: z.array(organizationSchema),
	total: z.number(),
	totalCredits: z.string(),
	limit: z.number(),
	offset: z.number(),
});

// The org's anti-abuse trust tier as the gateway resolves it (see
// packages/shared/src/spend-tier.ts). `exempt` says why the ladder does not
// apply: enterprise orgs have no limits at all; dev/chat plans use flat
// endpoint limits instead of the tier ladder.
const trustTierSchema = z.object({
	exempt: z.enum(["none", "enterprise", "dev", "chat"]),
	tier: z.number(),
	// True when an admin pinned the tier (trustTierOverride); the pin wins
	// over the computed age/spend ladder.
	overridden: z.boolean(),
	accountAgeDays: z.number(),
	qualifyingSpendUsd: z.number(),
	rpmMultiplier: z.number(),
	dailyCapUsd: z.number(),
	monthlyCapUsd: z.number(),
	topUpDailyCapUsd: z.number(),
});

// The gateway content filter tier: the trust tier by default, or the admin
// pin. Enterprise orgs are sampled and logged but exempt from blocking.
const contentFilterTierSchema = z.object({
	exempt: z.boolean(),
	tier: z.number(),
	overridden: z.boolean(),
	level: z.enum(["strict", "lenient"]),
	logOnly: z.boolean(),
});

const orgMetricsSchema = z.object({
	organization: organizationSchema,
	trustTier: trustTierSchema,
	contentFilterTier: contentFilterTierSchema,
	window: tokenWindowSchema,
	startDate: z.string(),
	endDate: z.string(),
	totalRequests: z.number(),
	totalTokens: z.number(),
	totalCost: z.number(),
	creditsRequestCount: z.number(),
	apiKeysRequestCount: z.number(),
	creditsCost: z.number(),
	apiKeysCost: z.number(),
	inputTokens: z.number(),
	inputCost: z.number(),
	outputTokens: z.number(),
	outputCost: z.number(),
	cachedTokens: z.number(),
	cachedCost: z.number(),
	cacheWriteTokens: z.number(),
	cacheWriteCost: z.number(),
	dataStorageCost: z.number(),
	mostUsedModel: z.string().nullable(),
	mostUsedProvider: z.string().nullable(),
	mostUsedModelCost: z.number(),
	discountSavings: z.number(),
	// All-time dollars paid for credits: completed Stripe top-ups (incl fees)
	// plus off-Stripe manual payments. Gifts are excluded. Net subtracts
	// completed refunds of those payments.
	allTimeTopUpsGross: z.string(),
	allTimeTopUpsNet: z.string(),
	// Credits granted via completed `credit_gift` rows.
	allTimeGiftedCredits: z.string(),
});

const transactionSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	type: z.string(),
	amount: z.string().nullable(),
	creditAmount: z.string().nullable(),
	currency: z.string(),
	status: z.string(),
	description: z.string().nullable(),
	// Off-Stripe payment channel and its reference, set on manually recorded
	// payments only.
	paymentMethod: z.string().nullable(),
	externalReference: z.string().nullable(),
	stripePaymentIntentId: z.string().nullable(),
	stripeInvoiceId: z.string().nullable(),
	stripeRefundId: z.string().nullable(),
	refundability: z
		.object({
			refundable: z.boolean(),
			reason: z.string().nullable(),
			refundedAmount: z.string(),
			refundableAmount: z.string(),
		})
		.nullable(),
});

const transactionsListSchema = z.object({
	organization: organizationSchema,
	transactions: z.array(transactionSchema),
	total: z.number(),
	limit: z.number(),
	offset: z.number(),
});

const projectSchema = z.object({
	id: z.string(),
	name: z.string(),
	mode: z.string(),
	status: z.string().nullable(),
	cachingEnabled: z.boolean(),
	createdAt: z.string(),
});

const projectsListSchema = z.object({
	projects: z.array(projectSchema),
	total: z.number(),
});

const iamRuleTypeAdminSchema = z.enum([
	"allow_models",
	"deny_models",
	"allow_pricing",
	"deny_pricing",
	"allow_providers",
	"deny_providers",
	"allow_ip_cidrs",
	"deny_ip_cidrs",
]);

const iamRuleValueAdminSchema = z.object({
	models: z.array(z.string()).optional(),
	providers: z.array(z.string()).optional(),
	pricingType: z.enum(["free", "paid"]).optional(),
	maxInputPrice: z.number().optional(),
	maxOutputPrice: z.number().optional(),
	ipCidrs: z.array(z.string()).optional(),
});

const scopedIamRuleAdminSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	ruleType: iamRuleTypeAdminSchema,
	ruleValue: iamRuleValueAdminSchema,
	status: z.enum(["active", "inactive"]),
});

const iamRuleAdminSchema = scopedIamRuleAdminSchema.extend({
	apiKeyId: z.string(),
});

const apiKeySchema = z.object({
	id: z.string(),
	token: z.string(),
	description: z.string(),
	status: z.string().nullable(),
	usage: z.string(),
	usageLimit: z.string().nullable(),
	projectId: z.string(),
	projectName: z.string(),
	createdAt: z.string(),
	iamRules: z.array(iamRuleAdminSchema),
});

const keyStatusFilterSchema = z.enum(["all", "active", "inactive", "deleted"]);

type KeyStatusFilter = z.infer<typeof keyStatusFilterSchema>;

/**
 * Per-status totals for a key list. Always computed over every key of the
 * organization, never over the filtered rows, so the dashboard can show
 * "active / total" next to a list that only renders one status.
 */
const keyStatusCountsSchema = z.object({
	all: z.number(),
	active: z.number(),
	inactive: z.number(),
	deleted: z.number(),
});

type KeyStatusCounts = z.infer<typeof keyStatusCountsSchema>;

function emptyKeyStatusCounts(): KeyStatusCounts {
	return { all: 0, active: 0, inactive: 0, deleted: 0 };
}

function toKeyStatusCounts(
	rows: { status: string; count: number }[],
): KeyStatusCounts {
	const counts = emptyKeyStatusCounts();
	for (const row of rows) {
		const count = Number(row.count);
		counts.all += count;
		// A provider key in its teardown grace period counts as deleted.
		const status = row.status === "pending_deletion" ? "deleted" : row.status;
		if (status === "active" || status === "inactive" || status === "deleted") {
			counts[status] += count;
		}
	}
	return counts;
}

/**
 * Both key tables declare `status` nullable with an `active` default, so legacy
 * NULL rows have to be folded into `active` — otherwise they vanish from every
 * filtered view and from the counts.
 */
function keyStatusCondition(column: AnyColumn, status: KeyStatusFilter) {
	if (status === "all") {
		return undefined;
	}
	if (status === "active") {
		return or(eq(column, "active"), isNull(column));
	}
	if (status === "deleted") {
		return inArray(column, [...REMOVED_PROVIDER_KEY_STATUSES]);
	}
	return eq(column, status);
}

const apiKeysListSchema = z.object({
	apiKeys: z.array(apiKeySchema),
	total: z.number(),
	limit: z.number(),
	offset: z.number(),
	counts: keyStatusCountsSchema,
});

const providerKeyAdminSchema = z.object({
	id: z.string(),
	/** Masked token. The plaintext is never returned. */
	token: z.string(),
	/** HMAC fingerprint, matching `log.usedApiKeyHash` on requests this key served. */
	tokenHash: z.string().nullable(),
	provider: z.string(),
	name: z.string().nullable(),
	description: z.string().nullable(),
	baseUrl: z.string().nullable(),
	status: z.string().nullable(),
	/** USD spend cap; the key auto-deactivates when usage reaches it. */
	usageLimit: z.string().nullable(),
	/** Cumulative upstream spend (USD) attributed by the billing worker. */
	usage: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

const providerKeysListSchema = z.object({
	providerKeys: z.array(providerKeyAdminSchema),
	total: z.number(),
	counts: keyStatusCountsSchema,
});

// High-risk review state of a user (see `user.riskStatus`), returned wherever
// an admin may need to approve the account.
const accountRiskSchema = z.object({
	status: z.enum(["none", "flagged", "approved"]),
	flaggedAt: z.string().nullable(),
	source: z.enum(["signup", "email_verification"]).nullable(),
	ipAddress: z.string().nullable(),
	abuseConfidenceScore: z.number().nullable(),
	countryCode: z.string().nullable(),
	reviewedAt: z.string().nullable(),
});

const accountRiskColumns = {
	riskStatus: true,
	riskFlaggedAt: true,
	riskFlagSource: true,
	riskFlagIp: true,
	riskFlagDetails: true,
	riskReviewedAt: true,
} as const;

function toAccountRisk(
	user: Pick<typeof tables.user.$inferSelect, keyof typeof accountRiskColumns>,
): z.infer<typeof accountRiskSchema> {
	return {
		status: user.riskStatus,
		flaggedAt: user.riskFlaggedAt?.toISOString() ?? null,
		source: user.riskFlagSource,
		ipAddress: user.riskFlagIp,
		abuseConfidenceScore: user.riskFlagDetails?.abuseConfidenceScore ?? null,
		countryCode: user.riskFlagDetails?.countryCode ?? null,
		reviewedAt: user.riskReviewedAt?.toISOString() ?? null,
	};
}

const memberSchema = z.object({
	id: z.string(),
	userId: z.string(),
	role: z.enum(["owner", "admin", "project_admin", "developer"]),
	createdAt: z.string(),
	roleAssignmentSource: z.enum(["manual", "sso"]),
	teamAssignmentSource: z.enum(["manual", "sso", "default"]),
	team: z
		.object({
			id: z.string(),
			name: z.string(),
			isDefault: z.boolean(),
		})
		.nullable(),
	iamRules: z.array(scopedIamRuleAdminSchema),
	user: z.object({
		id: z.string(),
		email: z.string(),
		name: z.string().nullable(),
		emailVerified: z.boolean(),
		status: z.enum(["active", "deactivated"]),
		risk: accountRiskSchema,
		organizations: z.object({
			count: z.number().int(),
			limit: z.number().int(),
			// Admin override. Null = the default limit applies.
			limitOverride: z.number().int().nullable(),
		}),
	}),
});

const organizationTeamAdminSchema = z.object({
	id: z.string(),
	name: z.string(),
	isDefault: z.boolean(),
	createdAt: z.string(),
	updatedAt: z.string(),
	budget: z.object({
		maxApiKeys: z.number().nullable(),
		usageLimit: z.string().nullable(),
		periodUsageLimit: z.string().nullable(),
		periodUsageDurationValue: z.number().nullable(),
		periodUsageDurationUnit: z
			.enum(["hour", "day", "week", "month"])
			.nullable(),
	}),
	members: z.array(
		z.object({
			id: z.string(),
			userId: z.string(),
			name: z.string().nullable(),
			email: z.string(),
		}),
	),
	projects: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
		}),
	),
	iamRules: z.array(scopedIamRuleAdminSchema),
});

const membersListSchema = z.object({
	members: z.array(memberSchema),
	total: z.number(),
	teams: z.array(organizationTeamAdminSchema),
	teamTotal: z.number(),
});

const getMetrics = createRoute({
	method: "get",
	path: "/metrics",
	request: {
		query: z.object({
			range: timeseriesRangeSchema.default("all").optional(),
			from: z.string().optional(),
			to: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: adminMetricsSchema.openapi({}),
				},
			},
			description: "Admin dashboard metrics.",
		},
	},
});

const sortBySchema = z.enum([
	"name",
	"billingEmail",
	"kind",
	"plan",
	"devPlan",
	"credits",
	"createdAt",
	"status",
	"totalCreditsAllTime",
	"totalSubscriptionValue",
	"totalSpent",
	"totalRequests",
	"totalTokens",
]);

const sortOrderSchema = z.enum(["asc", "desc"]);

const getOrganizations = createRoute({
	method: "get",
	path: "/organizations",
	request: {
		query: z.object({
			limit: z.coerce.number().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
			search: z.string().optional(),
			sortBy: sortBySchema.default("createdAt").optional(),
			sortOrder: sortOrderSchema.default("desc").optional(),
			// Usage window (YYYY-MM-DD) for the spend/request/token columns.
			// Omitting both means all time.
			from: z.string().optional(),
			to: z.string().optional(),
			kind: z.enum(["default", "devpass", "chat"]).optional(),
			plan: z.enum(["free", "pro", "enterprise"]).optional(),
			trialActive: z.enum(["true", "false"]).optional(),
			// Minimum total spend (USD) within the usage window.
			minSpent: z.coerce.number().min(0).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: organizationsListSchema.openapi({}),
				},
			},
			description: "List of organizations.",
		},
	},
});

const getOrganizationMetrics = createRoute({
	method: "get",
	path: "/organizations/{orgId}",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		query: z.object({
			window: tokenWindowSchema.default("1d").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: orgMetricsSchema.openapi({}),
				},
			},
			description: "Organization metrics.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

const getOrganizationTransactions = createRoute({
	method: "get",
	path: "/organizations/{orgId}/transactions",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		query: z.object({
			limit: z.coerce.number().min(1).max(100).default(25).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: transactionsListSchema.openapi({}),
				},
			},
			description: "Organization transactions.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

const getOrganizationProjects = createRoute({
	method: "get",
	path: "/organizations/{orgId}/projects",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: projectsListSchema.openapi({}),
				},
			},
			description: "Organization projects.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

const getOrganizationApiKeys = createRoute({
	method: "get",
	path: "/organizations/{orgId}/api-keys",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		query: z.object({
			limit: z.coerce.number().min(1).max(100).default(25).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
			status: keyStatusFilterSchema.default("active").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: apiKeysListSchema.openapi({}),
				},
			},
			description: "Organization API keys.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

const getOrganizationProviderKeys = createRoute({
	method: "get",
	path: "/organizations/{orgId}/provider-keys",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		query: z.object({
			status: keyStatusFilterSchema.default("active").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: providerKeysListSchema.openapi({}),
				},
			},
			description: "Organization provider keys.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

const getOrganizationMembers = createRoute({
	method: "get",
	path: "/organizations/{orgId}/members",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: membersListSchema.openapi({}),
				},
			},
			description: "Organization members.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

// Credit revenue excludes virtual plan allowances, gifts, wallet bookkeeping
// and refunds; refunds are netted out separately on gross and credit bases.
const creditRevenueFilter = and(
	ne(tables.transaction.type, "credit_gift"),
	ne(tables.transaction.type, "enterprise_license_fee"),
	notPlanFilter,
	notEndUserNonRevenueFilter,
	notRefundFilter,
);

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAILY_SERIES_DAYS = 5 * 366;
const MAX_DAILY_SERIES_MS = MAX_DAILY_SERIES_DAYS * ONE_DAY_MS;

const booleanQueryParam = z
	.enum(["true", "false"])
	.transform((v) => v === "true");
const isoDateQuerySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

type TimeseriesRange = z.infer<typeof timeseriesRangeSchema>;

const TIMESERIES_RANGE_DAYS: Record<TimeseriesRange, number | null> = {
	"7d": 7,
	"30d": 30,
	"90d": 90,
	"365d": 365,
	all: null,
};

function parseAdminDayRange(
	from: string | undefined,
	to: string | undefined,
): { startDate: Date; endDate: Date } | null {
	if (!from || !to) {
		return null;
	}
	const startDate = new Date(from + "T00:00:00");
	startDate.setUTCHours(0, 0, 0, 0);
	const endDate = new Date(to + "T23:59:59");
	endDate.setUTCHours(23, 59, 59, 999);
	return { startDate, endDate };
}

function timeseriesRangeStart(range: TimeseriesRange, now: Date): Date | null {
	const days = TIMESERIES_RANGE_DAYS[range];
	if (days === null) {
		return null;
	}
	const rangeMs = days * ONE_DAY_MS;
	const startDate = new Date(now.getTime() - rangeMs);
	startDate.setUTCHours(0, 0, 0, 0);
	return startDate;
}

function dateRangeFilter(
	column: AnyColumn,
	startDate: Date | null,
	endDate: Date | null,
) {
	return and(
		startDate ? gte(column, startDate) : undefined,
		endDate ? lte(column, endDate) : undefined,
	);
}

function parseIsoDayRange(from: string, to: string) {
	const startDate = new Date(from + "T00:00:00.000Z");
	const endDate = new Date(to + "T23:59:59.999Z");
	if (
		Number.isNaN(startDate.getTime()) ||
		Number.isNaN(endDate.getTime()) ||
		startDate.toISOString().slice(0, 10) !== from ||
		endDate.toISOString().slice(0, 10) !== to
	) {
		throw new HTTPException(400, { message: "Invalid date range" });
	}
	return { startDate, endDate };
}

function assertDailySeriesSpan(startDate: Date, endDate: Date): void {
	if (endDate.getTime() - startDate.getTime() > MAX_DAILY_SERIES_MS) {
		throw new HTTPException(400, {
			message: `Date range must not exceed ${MAX_DAILY_SERIES_DAYS} days`,
		});
	}
}

function sumTransactionWhere(column: AnyColumn, filter: SQL | undefined) {
	return sql<number>`COALESCE(SUM(${column}) FILTER (WHERE ${filter}), 0)`;
}

admin.openapi(getMetrics, async (c) => {
	const query = c.req.valid("query");
	const { from, to } = query;

	const explicitRange = parseAdminDayRange(from, to);
	const startDate =
		explicitRange?.startDate ??
		timeseriesRangeStart(query.range ?? "all", new Date());
	const endDate = explicitRange?.endDate ?? null;

	const userDateFilter = dateRangeFilter(
		tables.user.createdAt,
		startDate,
		endDate,
	);
	const transactionDateFilter = dateRangeFilter(
		tables.transaction.createdAt,
		startDate,
		endDate,
	);
	const orgDateFilter = dateRangeFilter(
		tables.organization.createdAt,
		startDate,
		endDate,
	);
	const projectStatsDateFilter = dateRangeFilter(
		projectHourlyStats.hourTimestamp,
		startDate,
		endDate,
	);

	// Combine counts and transaction totals; run independent aggregates together.
	const usersQuery = db
		.select({
			count: sql<number>`COUNT(*)`,
			verified: sql<number>`COUNT(*) FILTER (WHERE ${tables.user.emailVerified})`,
		})
		.from(tables.user)
		.where(userDateFilter);
	// stripe_invoice_id is unique; plan revenue needs no correlated dedup scan.
	const transactionQuery = db
		.select({
			payingCustomers: sql<number>`COUNT(DISTINCT CASE WHEN ${paidTransactionFilter} THEN ${tables.transaction.organizationId} END)`,
			totalRevenue: sumTransactionWhere(
				tables.transaction.creditAmount,
				creditRevenueFilter,
			),
			totalToppedUp: sumTransactionWhere(
				tables.transaction.creditAmount,
				and(notPlanFilter, notEndUserWalletFilter),
			),
			totalToppedUpGifted: sumTransactionWhere(
				tables.transaction.creditAmount,
				eq(tables.transaction.type, "credit_gift"),
			),
			totalProcessed: sumTransactionWhere(
				tables.transaction.amount,
				creditRevenueFilter,
			),
			totalGiftedCredits: sumTransactionWhere(
				tables.transaction.creditAmount,
				eq(tables.transaction.type, "credit_gift"),
			),
			bonusCredits: sumTransactionWhere(
				tables.transaction.creditAmount,
				eq(tables.transaction.type, "end_user_bonus"),
			),
			totalRefunds: sumTransactionWhere(
				tables.transaction.amount,
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
			),
			refundedCredits: sumTransactionWhere(
				tables.transaction.creditAmount,
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
			),
			grossCreditsRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					inArray(tables.transaction.type, ["credit_topup", "end_user_topup"]),
					// Only credit_topup on DevPass moves to its own split.
					or(
						ne(tables.organization.kind, "devpass"),
						ne(tables.transaction.type, "credit_topup"),
					),
					sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
				),
			),
			grossSdkPaymentsRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					eq(tables.transaction.type, "end_user_topup"),
					sql`${tables.transaction.amount} > 0`,
				),
			),
			grossDevpassTopupsRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					eq(tables.transaction.type, "credit_topup"),
					eq(tables.organization.kind, "devpass"),
					sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
				),
			),
			grossDevpassRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					eq(tables.organization.kind, "devpass"),
					inArray(tables.transaction.type, [
						...DEV_PLAN_SUBSCRIPTION_TX_TYPES,
						...LEGACY_DEV_PLAN_TX_TYPES,
					]),
				),
			),
			grossResetPassRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					eq(tables.organization.kind, "devpass"),
					eq(tables.transaction.type, "dev_plan_reset_pass"),
				),
			),
			grossChatPlansRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					eq(tables.organization.kind, "chat"),
					inArray(tables.transaction.type, [...CHAT_PLAN_TX_TYPES]),
				),
			),
			grossProSubscriptionsRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					ne(tables.organization.kind, "devpass"),
					inArray(tables.transaction.type, [...LEGACY_DEV_PLAN_TX_TYPES]),
				),
			),
			grossManualPaymentsRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					eq(tables.transaction.type, "credit_manual_payment"),
					sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
				),
			),
			grossEnterpriseDealsRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					eq(tables.transaction.type, "enterprise_license_fee"),
					sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
				),
			),
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(eq(tables.transaction.status, "completed"), transactionDateFilter),
		);

	// Airside gateway margin, per carrier. dayTimestamp is `timestamp without
	// time zone`, so compare against UTC strings rather than Date parameters.
	const toUtcTimestamp = (date: Date) =>
		date.toISOString().slice(0, 19).replace("T", " ");
	const airsideMarginDateFilter = and(
		startDate
			? sql`${globalModelStats.dayTimestamp} >= ${toUtcTimestamp(startDate)}::timestamp`
			: undefined,
		endDate
			? sql`${globalModelStats.dayTimestamp} <= ${toUtcTimestamp(endDate)}::timestamp`
			: undefined,
	);

	const orgsRowQuery = db
		.select({
			count: sql<number>`COUNT(*)`.as("count"),
		})
		.from(tables.organization)
		.where(orgDateFilter);
	const spentRowQuery = db
		.select({
			value:
				sql<number>`COALESCE(SUM(CAST(${projectHourlyStats.cost} AS NUMERIC)), 0)`.as(
					"value",
				),
			creditsValue:
				sql<number>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
					"creditsValue",
				),
			apiKeysValue:
				sql<number>`COALESCE(SUM(CAST(${projectHourlyStats.apiKeysCost} AS NUMERIC)), 0)`.as(
					"apiKeysValue",
				),
			// What the worker actually debits from credit balances: credits-mode
			// rows at full cost plus BYOK rows' data-storage cost.
			debitedValue:
				sql<number>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0) + COALESCE(SUM(CAST(${projectHourlyStats.apiKeysDataStorageCost} AS NUMERIC)), 0)`.as(
					"debitedValue",
				),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(
			and(
				projectStatsDateFilter,
				eq(tables.organization.devPlan, "none"),
				eq(tables.organization.chatPlan, "none"),
				// Separate legacy history so a large Pro subscription history cannot
				// turn an anti-join into repeated checks of irrelevant plan rows.
				sql`NOT EXISTS (
					SELECT 1 FROM ${tables.transaction} t
					WHERE t.organization_id = ${tables.organization.id}
					AND t.type IN (
						'dev_plan_start', 'dev_plan_upgrade', 'dev_plan_downgrade', 'dev_plan_renewal',
						'chat_plan_start', 'chat_plan_upgrade', 'chat_plan_downgrade', 'chat_plan_renewal'
					)
				)`,
				sql`(${tables.organization.kind} <> 'devpass' OR NOT EXISTS (
					SELECT 1 FROM ${tables.transaction} t
					WHERE t.organization_id = ${tables.organization.id}
					AND t.type IN ('subscription_start', 'subscription_cancel', 'subscription_end')
				))`,
			),
		);
	const grossProviderListingRowQuery = db
		.select({
			value:
				sql<number>`COALESCE(SUM(CAST(${tables.providerListingPayment.amount} AS NUMERIC)), 0)`.as(
					"value",
				),
		})
		.from(tables.providerListingPayment)
		.where(
			dateRangeFilter(tables.providerListingPayment.paidAt, startDate, endDate),
		);
	const airsideMarginRowsQuery = db
		.select({
			providerId: tables.providerRoutingSettings.providerId,
			companyName: tables.providerCompany.name,
			amount:
				sql<number>`coalesce(sum(cast(${globalModelStats.providerMarginAmount} as double precision)), 0)`.as(
					"amount",
				),
		})
		.from(tables.providerRoutingSettings)
		.innerJoin(
			tables.providerCompany,
			eq(
				tables.providerRoutingSettings.providerCompanyId,
				tables.providerCompany.id,
			),
		)
		.leftJoin(
			globalModelStats,
			and(
				eq(
					globalModelStats.usedProvider,
					tables.providerRoutingSettings.providerId,
				),
				eq(globalModelStats.usedMode, "credits"),
				airsideMarginDateFilter,
			),
		)
		.where(isNull(tables.providerRoutingSettings.modelId))
		.groupBy(
			tables.providerRoutingSettings.providerId,
			tables.providerCompany.name,
		);
	const [
		[signupsRow],
		[transactionRow],
		[orgsRow],
		[spentRow],
		[grossProviderListingRow],
		airsideMarginRows,
	] = await Promise.all([
		usersQuery,
		transactionQuery,
		orgsRowQuery,
		spentRowQuery,
		grossProviderListingRowQuery,
		airsideMarginRowsQuery,
	]);

	const totalSignups = Number(signupsRow?.count ?? 0);
	const verifiedUsers = Number(signupsRow?.verified ?? 0);
	const payingCustomers = Number(transactionRow?.payingCustomers ?? 0);
	const totalRevenue = Number(transactionRow?.totalRevenue ?? 0);
	const totalOrganizations = Number(orgsRow?.count ?? 0);
	const totalToppedUp = Number(transactionRow?.totalToppedUp ?? 0);
	const totalToppedUpGifted = Number(transactionRow?.totalToppedUpGifted ?? 0);
	const totalSpent = Number(spentRow?.value ?? 0);
	const totalCreditsSpent = Number(spentRow?.creditsValue ?? 0);
	const totalApiKeysSpent = Number(spentRow?.apiKeysValue ?? 0);
	const totalDebitedSpend = Number(spentRow?.debitedValue ?? 0);
	const totalProcessed = Number(transactionRow?.totalProcessed ?? 0);
	const totalGiftedCredits = Number(transactionRow?.totalGiftedCredits ?? 0);
	const totalBonusCredits = -Number(transactionRow?.bonusCredits ?? 0);
	const totalRefunds = Number(transactionRow?.totalRefunds ?? 0);
	const totalRefundedCredits = -Number(transactionRow?.refundedCredits ?? 0);
	const grossCreditsRevenue = Number(transactionRow?.grossCreditsRevenue ?? 0);
	const grossSdkPaymentsRevenue = Number(
		transactionRow?.grossSdkPaymentsRevenue ?? 0,
	);
	const grossDevpassTopupsRevenue = Number(
		transactionRow?.grossDevpassTopupsRevenue ?? 0,
	);
	const grossDevpassRevenue = Number(transactionRow?.grossDevpassRevenue ?? 0);
	const grossResetPassRevenue = Number(
		transactionRow?.grossResetPassRevenue ?? 0,
	);
	const grossChatPlansRevenue = Number(
		transactionRow?.grossChatPlansRevenue ?? 0,
	);
	const grossProSubscriptionsRevenue = Number(
		transactionRow?.grossProSubscriptionsRevenue ?? 0,
	);
	const grossManualPaymentsRevenue = Number(
		transactionRow?.grossManualPaymentsRevenue ?? 0,
	);
	const grossEnterpriseDealsRevenue = Number(
		transactionRow?.grossEnterpriseDealsRevenue ?? 0,
	);
	const grossProviderListingRevenue = Number(
		grossProviderListingRow?.value ?? 0,
	);

	const airsideMarginByCarrier = airsideMarginRows
		.map((row) => ({
			providerId: row.providerId,
			companyName: row.companyName,
			amount: Number(row.amount ?? 0),
		}))
		.sort((a, b) => b.amount - a.amount);
	const airsideMarginProfit = airsideMarginByCarrier.reduce(
		(sum, row) => sum + row.amount,
		0,
	);

	const grossRevenue =
		grossCreditsRevenue +
		grossDevpassRevenue +
		grossDevpassTopupsRevenue +
		grossResetPassRevenue +
		grossChatPlansRevenue +
		grossProSubscriptionsRevenue +
		grossManualPaymentsRevenue +
		grossEnterpriseDealsRevenue +
		grossProviderListingRevenue;

	// Balance derivation must use debited spend, not blended cost: BYOK usage
	// never drains purchased credits, so subtracting it would understate
	// unusedCredits (and overstate overage) for orgs with BYOK traffic.
	const rawBalance = totalToppedUp - totalDebitedSpend;
	const unusedCredits = Math.max(0, rawBalance);
	const unusedCreditsExcludingGifts = Math.max(
		0,
		rawBalance - totalToppedUpGifted,
	);
	const overage = Math.max(0, -rawBalance);

	return c.json({
		totalSignups,
		verifiedUsers,
		payingCustomers,
		totalRevenue,
		totalProcessed,
		totalOrganizations,
		totalToppedUp,
		totalToppedUpGifted,
		totalSpent,
		totalCreditsSpent,
		totalApiKeysSpent,
		totalDebitedSpend,
		unusedCredits,
		unusedCreditsExcludingGifts,
		overage,
		totalGiftedCredits,
		totalBonusCredits,
		totalRefunds,
		totalRefundedCredits,
		grossRevenue,
		grossCreditsRevenue,
		grossSdkPaymentsRevenue,
		grossDevpassRevenue,
		grossDevpassTopupsRevenue,
		grossResetPassRevenue,
		grossChatPlansRevenue,
		grossProSubscriptionsRevenue,
		grossManualPaymentsRevenue,
		grossEnterpriseDealsRevenue,
		grossProviderListingRevenue,
		airsideMarginProfit,
		airsideMarginByCarrier,
	});
});

const getTimeseries = createRoute({
	method: "get",
	path: "/metrics/timeseries",
	request: {
		query: z.object({
			range: timeseriesRangeSchema.default("all").optional(),
			from: z.string().optional(),
			to: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: adminTimeseriesSchema.openapi({}),
				},
			},
			description: "Admin dashboard timeseries metrics.",
		},
	},
});

admin.openapi(getTimeseries, async (c) => {
	const query = c.req.valid("query");
	const { from, to } = query;

	const now = new Date();
	const explicitRange = parseAdminDayRange(from, to);
	let startDate: Date;
	let endDate: Date;

	if (explicitRange) {
		({ startDate, endDate } = explicitRange);
	} else {
		endDate = new Date(now);
		endDate.setUTCHours(23, 59, 59, 999);
		const rangeStart = timeseriesRangeStart(query.range ?? "all", now);
		if (rangeStart) {
			startDate = rangeStart;
		} else {
			const [oldest] = await db
				.select({
					minDate: sql<string>`MIN(${tables.user.createdAt})`.as("minDate"),
				})
				.from(tables.user);
			startDate = oldest?.minDate ? new Date(oldest.minDate) : new Date(now);
			startDate.setUTCHours(0, 0, 0, 0);
		}
	}

	// One bucket holds all pre-range history for the cumulative opening balance.
	const transactionDay = sql<
		string | null
	>`CASE WHEN ${lt(tables.transaction.createdAt, startDate)} THEN NULL ELSE DATE(${tables.transaction.createdAt})::text END`.as(
		"date",
	);
	const revenueQuery = db
		.select({
			date: transactionDay,
			revenue: sumTransactionWhere(
				tables.transaction.creditAmount,
				creditRevenueFilter,
			),
			enterpriseRevenue: sumTransactionWhere(
				tables.transaction.amount,
				eq(tables.transaction.type, "enterprise_license_fee"),
			),
			processed: sumTransactionWhere(
				tables.transaction.amount,
				creditRevenueFilter,
			),
			refunds: sumTransactionWhere(
				tables.transaction.amount,
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
			),
			refundedCredits: sumTransactionWhere(
				tables.transaction.creditAmount,
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
			),
			devpassRevenue: sumTransactionWhere(
				tables.transaction.amount,
				and(
					eq(tables.organization.kind, "devpass"),
					inArray(tables.transaction.type, [
						...DEV_PLAN_TX_TYPES,
						...LEGACY_DEV_PLAN_TX_TYPES,
					]),
				),
			),
			devpassRefunds: sumTransactionWhere(
				tables.transaction.amount,
				and(
					inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
					eq(tables.organization.kind, "devpass"),
					sql`original.type IN (${sql.join(
						[...DEV_PLAN_TX_TYPES, ...LEGACY_DEV_PLAN_TX_TYPES].map(
							(type) => sql`${type}`,
						),
						sql`, `,
					)})`,
				),
			),
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.leftJoin(
			sql`${tables.transaction} original`,
			and(
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				sql`original.id = ${tables.transaction.relatedTransactionId}`,
			),
		)
		.where(
			and(
				eq(tables.transaction.status, "completed"),
				lte(tables.transaction.createdAt, endDate),
			),
		)
		.groupBy(sql`"date"`);

	const firstPayment = db
		.select({
			firstPaidAt: sql<string>`MIN(${tables.transaction.createdAt})`.as(
				"first_paid_at",
			),
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.status, "completed"),
				paidTransactionFilter,
				lte(tables.transaction.createdAt, endDate),
			),
		)
		.groupBy(tables.transaction.organizationId)
		.as("first_payment");
	const paidDay = sql<
		string | null
	>`CASE WHEN ${firstPayment.firstPaidAt} < ${startDate.toISOString()}::timestamp THEN NULL ELSE DATE(${firstPayment.firstPaidAt})::text END`.as(
		"date",
	);
	const paidQuery = db
		.select({ date: paidDay, count: sql<number>`COUNT(*)` })
		.from(firstPayment)
		.groupBy(sql`"date"`);
	const signupsQuery = db
		.select({
			date: sql<string>`DATE(${tables.user.createdAt})`,
			count: sql<number>`COUNT(*)`,
		})
		.from(tables.user)
		.where(
			and(
				gte(tables.user.createdAt, startDate),
				lte(tables.user.createdAt, endDate),
			),
		)
		.groupBy(sql`DATE(${tables.user.createdAt})`);
	const [revenueRows, paidRows, signupsPerDay] = await Promise.all([
		revenueQuery,
		paidQuery,
		signupsQuery,
	]);
	const preRange = revenueRows.find((row) => row.date === null);
	const preRangeRevenue = Number(preRange?.revenue ?? 0);
	const preRangeProcessed = Number(preRange?.processed ?? 0);
	const preRangeRefunds = Number(preRange?.refunds ?? 0);
	const preRangeRefundedCredits = -Number(preRange?.refundedCredits ?? 0);
	const preRangeDevpassRevenue = Number(preRange?.devpassRevenue ?? 0);
	const preRangeDevpassRefunds = Number(preRange?.devpassRefunds ?? 0);
	const preRangeEnterpriseRevenue = Number(preRange?.enterpriseRevenue ?? 0);
	const preRangeCount = Number(
		paidRows.find((row) => row.date === null)?.count ?? 0,
	);
	const signupsMap = new Map(
		signupsPerDay.map((row) => [row.date, Number(row.count)]),
	);
	const newPaidMap = new Map(
		paidRows.map((row) => [row.date, Number(row.count)]),
	);
	const revenueMap = new Map(
		revenueRows.map((row) => [row.date, Number(row.revenue)]),
	);
	const processedMap = new Map(
		revenueRows.map((row) => [row.date, Number(row.processed)]),
	);
	const refundsMap = new Map(
		revenueRows.map((row) => [row.date, Number(row.refunds)]),
	);
	const refundedCreditsMap = new Map(
		revenueRows.map((row) => [row.date, -Number(row.refundedCredits)]),
	);
	const devpassRevenueMap = new Map(
		revenueRows.map((row) => [row.date, Number(row.devpassRevenue)]),
	);
	const devpassRefundsMap = new Map(
		revenueRows.map((row) => [row.date, Number(row.devpassRefunds)]),
	);
	const enterpriseRevenueMap = new Map(
		revenueRows.map((row) => [row.date, Number(row.enterpriseRevenue)]),
	);

	// Fill all dates in range
	const data: Array<{
		date: string;
		signups: number;
		paidCustomers: number;
		revenue: number;
		processed: number;
		refunds: number;
		refundedCredits: number;
		net: number;
		devpassRevenue: number;
		devpassRefunds: number;
		devpassNet: number;
		enterpriseRevenue: number;
		dailySignups: number;
		dailyPaidCustomers: number;
		dailyNet: number;
		dailyDevpassNet: number;
		dailyEnterpriseRevenue: number;
	}> = [];
	let cumulativePaid = preRangeCount;
	let totalSignups = 0;
	let totalRevenue = preRangeRevenue;
	let totalProcessed = preRangeProcessed;
	let totalRefunds = preRangeRefunds;
	let totalRefundedCredits = preRangeRefundedCredits;
	let totalDevpassRevenue = preRangeDevpassRevenue;
	let totalDevpassRefunds = preRangeDevpassRefunds;
	let totalEnterpriseRevenue = preRangeEnterpriseRevenue;

	const totalDays = Math.ceil(
		(endDate.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000),
	);
	for (let i = 0; i < totalDays; i++) {
		// eslint-disable-next-line no-mixed-operators
		const current = new Date(startDate.getTime() + i * 24 * 60 * 60 * 1000);
		const dateStr = current.toISOString().split("T")[0];
		const dailySignups = signupsMap.get(dateStr) ?? 0;
		const dailyRevenue = revenueMap.get(dateStr) ?? 0;
		const dailyProcessed = processedMap.get(dateStr) ?? 0;
		const dailyRefunds = refundsMap.get(dateStr) ?? 0;
		const dailyRefundedCredits = refundedCreditsMap.get(dateStr) ?? 0;
		const dailyDevpassRevenue = devpassRevenueMap.get(dateStr) ?? 0;
		const dailyDevpassRefunds = devpassRefundsMap.get(dateStr) ?? 0;
		const dailyEnterpriseRevenue = enterpriseRevenueMap.get(dateStr) ?? 0;
		const dailyPaidCustomers = newPaidMap.get(dateStr) ?? 0;
		cumulativePaid += dailyPaidCustomers;

		totalSignups += dailySignups;
		totalRevenue += dailyRevenue;
		totalProcessed += dailyProcessed;
		totalRefunds += dailyRefunds;
		totalRefundedCredits += dailyRefundedCredits;
		totalDevpassRevenue += dailyDevpassRevenue;
		totalDevpassRefunds += dailyDevpassRefunds;
		totalEnterpriseRevenue += dailyEnterpriseRevenue;

		data.push({
			date: dateStr,
			signups: totalSignups,
			paidCustomers: cumulativePaid,
			revenue: totalRevenue,
			processed: totalProcessed,
			refunds: totalRefunds,
			refundedCredits: totalRefundedCredits,
			net: totalRevenue - totalRefundedCredits,
			devpassRevenue: totalDevpassRevenue,
			devpassRefunds: totalDevpassRefunds,
			devpassNet: totalDevpassRevenue - totalDevpassRefunds,
			enterpriseRevenue: totalEnterpriseRevenue,
			dailySignups,
			dailyPaidCustomers,
			dailyNet: dailyRevenue - dailyRefundedCredits,
			dailyDevpassNet: dailyDevpassRevenue - dailyDevpassRefunds,
			dailyEnterpriseRevenue,
		});
	}

	return c.json({
		range: query.range ?? "all",
		data,
		totals: {
			signups: totalSignups,
			paidCustomers: cumulativePaid,
			revenue: totalRevenue,
			processed: totalProcessed,
			refunds: totalRefunds,
			refundedCredits: totalRefundedCredits,
			net: totalRevenue - totalRefundedCredits,
			devpassRevenue: totalDevpassRevenue,
			devpassRefunds: totalDevpassRefunds,
			devpassNet: totalDevpassRevenue - totalDevpassRefunds,
			enterpriseRevenue: totalEnterpriseRevenue,
		},
	});
});

const globalStatsRangeSchema = z.enum([
	"24h",
	"7d",
	"30d",
	"90d",
	"365d",
	"all",
]);
const globalStatsGroupBySchema = z.enum([
	"model",
	"source",
	"mode",
	"kind",
	"providerKey",
]);
// Breakdown key for traffic no provider key served (env-var credentials).
const GLOBAL_STATS_NO_PROVIDER_KEY = "none";
const globalStatsModelViewSchema = z.enum(["mapping", "canonical", "provider"]);
// Billing mode filter. "total" blends every mode, including the "unknown"
// rows that predate per-mode attribution.
const globalStatsModeSchema = z.enum([
	"total",
	"credits",
	"api-keys",
	"unknown",
]);
const globalStatsKindSchema = z.enum([
	"all",
	"default",
	"devpass",
	"chat",
	"unknown",
]);
const globalStatsDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// Every metric is scoped by the mode/kind filters, because both are part of
// the aggregation key rather than denormalized column pairs.
const globalStatsMetricsSchema = z.object({
	requestCount: z.number(),
	errorCount: z.number(),
	cacheCount: z.number(),
	inputTokens: z.number(),
	cachedTokens: z.number(),
	cacheWriteTokens: z.number(),
	outputTokens: z.number(),
	reasoningTokens: z.number(),
	totalTokens: z.number(),
	cost: z.number(),
	inputCost: z.number(),
	cachedInputCost: z.number(),
	cacheWriteInputCost: z.number(),
	outputCost: z.number(),
	requestCost: z.number(),
	imageInputCost: z.number(),
	imageOutputCost: z.number(),
	audioInputCost: z.number(),
	audioOutputCost: z.number(),
	videoOutputCost: z.number(),
});

type GlobalStatsRowMetrics = z.infer<typeof globalStatsMetricsSchema>;

const GLOBAL_STATS_METRIC_KEYS = Object.keys(
	globalStatsMetricsSchema.shape,
) as (keyof GlobalStatsRowMetrics)[];

function emptyGlobalStatsMetrics(): GlobalStatsRowMetrics {
	return Object.fromEntries(
		GLOBAL_STATS_METRIC_KEYS.map((key) => [key, 0]),
	) as GlobalStatsRowMetrics;
}

// How the selected range splits across the *other* dimension, so the blended
// view can show its composition without a second request. `byMode` honours the
// kind filter and vice versa, so both always reconcile with `totals`.
const globalStatsCompositionItemSchema = z
	.object({
		key: z.string(),
		label: z.string(),
		requestCount: z.number(),
		cost: z.number(),
		totalTokens: z.number(),
	})
	.openapi({});

const globalStatsTimeseriesPointSchema = globalStatsMetricsSchema
	.extend({
		date: z.string(),
	})
	.openapi({});

const globalStatsBreakdownItemSchema = globalStatsMetricsSchema
	.extend({
		key: z.string(),
		label: z.string(),
		// Canonical model behind a mapping row. Only the stored provider tells a
		// custom model id with a colon from a region suffix.
		canonicalKey: z.string().optional(),
	})
	.openapi({});

// Per-bucket, per-dimension point. Only the three chartable metrics are returned
// to keep the payload small; the client picks the top dimensions per metric and
// collapses the rest into an "Other" bucket.
const globalStatsTimeseriesBreakdownPointSchema = z
	.object({
		date: z.string(),
		key: z.string(),
		label: z.string(),
		requestCount: z.number(),
		cost: z.number(),
		totalTokens: z.number(),
	})
	.openapi({});

const globalStatsResponseSchema = z.object({
	granularity: z.enum(["hour", "day"]),
	timeZone: z.literal("UTC"),
	start: z.string(),
	end: z.string(),
	groupBy: globalStatsGroupBySchema,
	modelView: globalStatsModelViewSchema,
	mode: globalStatsModeSchema,
	kind: globalStatsKindSchema,
	providerKeyIds: z.array(z.string()),
	provider: z.string().nullable(),
	totals: globalStatsMetricsSchema,
	composition: z.object({
		byMode: z.array(globalStatsCompositionItemSchema),
		byKind: z.array(globalStatsCompositionItemSchema),
	}),
	timeseries: z.array(globalStatsTimeseriesPointSchema),
	timeseriesBreakdown: z.array(globalStatsTimeseriesBreakdownPointSchema),
	breakdown: z.array(globalStatsBreakdownItemSchema),
});

// Cost columns on the stats tables are `real` (float4), and Postgres accumulates
// SUM(real) in float4 as well — only ~7 significant digits. Past a few hundred
// thousand dollars the running sum's ulp is larger than a cent, so the result
// depends on how the rows happened to be grouped: the blended total and the
// per-mode / per-kind slices of the *same* rows drift apart by double-digit
// dollars and the cards visibly stop adding up. NUMERIC accumulation is exact,
// so every grouping of a set of rows yields the identical sum.
//
// The double-precision hop is required, not decorative: `real::numeric` goes
// through float4's 6-digit display form (1234.5678 -> 1234.57), which throws
// away more than the float4 sum did. `real::float8` is the exact stored value.
function sumMoney(column: AnyColumn, alias: string) {
	return sql<number>`COALESCE(SUM(CAST(CAST(${column} AS DOUBLE PRECISION) AS NUMERIC)), 0)::float8`.as(
		alias,
	);
}

const getGlobalStats = createRoute({
	method: "get",
	path: "/global-stats",
	request: {
		query: z.object({
			range: globalStatsRangeSchema.default("30d").optional(),
			from: globalStatsDateSchema.optional(),
			to: globalStatsDateSchema.optional(),
			groupBy: globalStatsGroupBySchema.default("model").optional(),
			modelView: globalStatsModelViewSchema.default("mapping").optional(),
			includeTimeseriesBreakdown: z
				.enum(["true", "false"])
				.default("true")
				.optional(),
			mode: globalStatsModeSchema.default("total").optional(),
			kind: globalStatsKindSchema.default("all").optional(),
			// Comma-separated provider credential ids; narrows every metric to
			// the requests they served, summed. Reads the per-credential table,
			// which has no x-source dimension, so `groupBy=source` falls back to
			// `model`.
			providerKeyId: z.string().optional(),
			// Narrows every metric to requests served by one provider (the
			// mapping's `usedProvider`). Reads the per-model table, which has no
			// x-source dimension either.
			provider: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: globalStatsResponseSchema.openapi({}),
				},
			},
			description: "Global aggregated stats grouped by model or x-source.",
		},
	},
});

admin.openapi(getGlobalStats, async (c) => {
	const query = c.req.valid("query");
	const providerKeyIds = [
		...new Set(
			(query.providerKeyId ?? "")
				.split(",")
				.map((id) => id.trim())
				.filter(Boolean),
		),
	];
	const byKey = providerKeyIds.length > 0;
	const provider = query.provider || null;
	const groupBy =
		(byKey || provider) && query.groupBy === "source"
			? "model"
			: (query.groupBy ?? "model");
	const modelView = query.modelView ?? "mapping";
	const includeTimeseriesBreakdown =
		query.includeTimeseriesBreakdown !== "false";
	const mode = query.mode ?? "total";
	const kind = query.kind ?? "all";

	const hourly = query.range === "24h" && !query.from && !query.to;
	const hourMs = 60 * 60 * 1000;
	const dayMs = 24 * 60 * 60 * 1000;
	const MAX_GLOBAL_STATS_DAYS = 731;

	// Only the model grouping needs the per-model table; source/mode/kind all
	// read the (much smaller) source table, which covers the same requests.
	// A credential or provider filter reads a per-model table for every
	// grouping, since both carry provider, model, mode and kind alike.
	const modelStats = hourly ? globalHourlyModelStats : globalModelStats;
	const keyStats = hourly
		? globalHourlyProviderKeyModelStats
		: globalProviderKeyModelStats;
	const sourceStats = hourly ? globalHourlySourceStats : globalSourceStats;
	const modelTable = byKey ? keyStats : modelStats;
	const sourceTable = byKey
		? keyStats
		: groupBy === "model" || provider
			? modelStats
			: sourceStats;

	const timestamp =
		"hourTimestamp" in sourceTable
			? sourceTable.hourTimestamp
			: sourceTable.dayTimestamp;

	// Narrowing happens in SQL, so every metric below — tokens, errors, cache,
	// per-part costs — reflects exactly the selected slice.
	const modeFilter = mode === "total" ? [] : [eq(sourceTable.usedMode, mode)];
	const kindFilter = kind === "all" ? [] : [eq(sourceTable.orgKind, kind)];
	const keyFilter = [
		...(byKey ? [inArray(keyStats.providerKeyId, providerKeyIds)] : []),
		...(provider ? [eq(modelTable.usedProvider, provider)] : []),
	];
	const dimensionFilter = [...modeFilter, ...kindFilter, ...keyFilter];

	// `all` means "all time": derive the span from the first/last recorded day
	// so the card matches the dashboard's all-time totals instead of silently
	// truncating to a fixed window.
	const allTime = !query.from && !query.to && query.range === "all";

	let startDate: Date;
	let endDate: Date;
	if (query.from && query.to) {
		startDate = new Date(query.from + "T00:00:00Z");
		startDate.setUTCHours(0, 0, 0, 0);
		endDate = new Date(query.to + "T00:00:00Z");
		endDate.setUTCHours(0, 0, 0, 0);
		if (endDate.getTime() < startDate.getTime()) {
			const tmp = startDate;
			startDate = endDate;
			endDate = tmp;
		}
	} else if (hourly) {
		({ start: startDate, end: endDate } = globalStatsHourlyRange());
	} else if (allTime) {
		const bounds = await db
			.select({
				minDay: sql<string | null>`to_char(MIN(${timestamp}), 'YYYY-MM-DD')`.as(
					"minDay",
				),
				maxDay: sql<string | null>`to_char(MAX(${timestamp}), 'YYYY-MM-DD')`.as(
					"maxDay",
				),
			})
			.from(sourceTable)
			.where(dimensionFilter.length ? and(...dimensionFilter) : undefined);
		const minDay = bounds[0]?.minDay ?? null;
		const maxDay = bounds[0]?.maxDay ?? null;
		endDate = maxDay ? new Date(maxDay + "T00:00:00Z") : new Date();
		endDate.setUTCHours(0, 0, 0, 0);
		startDate = minDay ? new Date(minDay + "T00:00:00Z") : new Date(endDate);
		startDate.setUTCHours(0, 0, 0, 0);
	} else {
		const range =
			query.range && query.range !== "all" && query.range !== "24h"
				? query.range
				: "30d";
		const rangeDays: Record<"7d" | "30d" | "90d" | "365d", number> = {
			"7d": 7,
			"30d": 30,
			"90d": 90,
			"365d": 365,
		};
		endDate = new Date();
		endDate.setUTCHours(0, 0, 0, 0);
		startDate = new Date(endDate.getTime() - (rangeDays[range] - 1) * dayMs); // eslint-disable-line no-mixed-operators
	}

	let days = Math.floor((endDate.getTime() - startDate.getTime()) / dayMs) + 1;
	if (days < 1) {
		days = 1;
	}
	// All-time spans the full recorded history; only bounded windows are capped.
	if (!allTime && days > MAX_GLOBAL_STATS_DAYS) {
		days = MAX_GLOBAL_STATS_DAYS;
		startDate = new Date(endDate.getTime() - (days - 1) * dayMs); // eslint-disable-line no-mixed-operators
	}

	const metricSumsFor = (table: typeof sourceTable) => ({
		// Counts are exact (SUM(int) accumulates in bigint) but this endpoint sums
		// all of history, so the result is carried as float8 rather than narrowed
		// back to int4 — a cross-tenant all-time request count outgrows 2^31.
		requestCount:
			sql<number>`COALESCE(SUM(${table.requestCount}), 0)::float8`.as(
				"requestCount",
			),
		errorCount:
			sql<number>`COALESCE(SUM(GREATEST(${table.errorCount} - ${table.clientErrorCount}, 0)), 0)::float8`.as(
				"errorCount",
			),
		cacheCount: sql<number>`COALESCE(SUM(${table.cacheCount}), 0)::float8`.as(
			"cacheCount",
		),
		inputTokens:
			sql<number>`COALESCE(SUM(CAST(${table.inputTokens} AS NUMERIC)), 0)::float8`.as(
				"inputTokens",
			),
		cachedTokens:
			sql<number>`COALESCE(SUM(CAST(${table.cachedTokens} AS NUMERIC)), 0)::float8`.as(
				"cachedTokens",
			),
		cacheWriteTokens:
			sql<number>`COALESCE(SUM(CAST(${table.cacheWriteTokens} AS NUMERIC)), 0)::float8`.as(
				"cacheWriteTokens",
			),
		outputTokens:
			sql<number>`COALESCE(SUM(CAST(${table.outputTokens} AS NUMERIC)), 0)::float8`.as(
				"outputTokens",
			),
		reasoningTokens:
			sql<number>`COALESCE(SUM(CAST(${table.reasoningTokens} AS NUMERIC)), 0)::float8`.as(
				"reasoningTokens",
			),
		totalTokens:
			sql<number>`COALESCE(SUM(CAST(${table.totalTokens} AS NUMERIC)), 0)::float8`.as(
				"totalTokens",
			),
		cost: sumMoney(table.cost, "cost"),
		inputCost: sumMoney(table.inputCost, "inputCost"),
		cachedInputCost: sumMoney(table.cachedInputCost, "cachedInputCost"),
		cacheWriteInputCost: sumMoney(
			table.cacheWriteInputCost,
			"cacheWriteInputCost",
		),
		outputCost: sumMoney(table.outputCost, "outputCost"),
		requestCost: sumMoney(table.requestCost, "requestCost"),
		imageInputCost: sumMoney(table.imageInputCost, "imageInputCost"),
		imageOutputCost: sumMoney(table.imageOutputCost, "imageOutputCost"),
		audioInputCost: sumMoney(table.audioInputCost, "audioInputCost"),
		audioOutputCost: sumMoney(table.audioOutputCost, "audioOutputCost"),
		videoOutputCost: sumMoney(table.videoOutputCost, "videoOutputCost"),
	});
	const metricSums = metricSumsFor(sourceTable);

	const dateExprFor = (column: typeof timestamp) =>
		hourly
			? sql<string>`to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as(
					"date",
				)
			: sql<string>`to_char(${column}, 'YYYY-MM-DD')`.as("date");
	const dateExpr = dateExprFor(timestamp);

	const rangeFilter = and(
		gte(timestamp, startDate),
		hourly ? lt(timestamp, endDate) : lte(timestamp, endDate),
	);
	const scopeFilter = and(rangeFilter, ...dimensionFilter);

	// The provider-key grouping splits the per-credential table, while the
	// totals and timeseries keep reading the full table: what no key served
	// becomes its own row below instead of silently shrinking the page.
	const byKeyGroup = groupBy === "providerKey";
	const breakdownTable = byKeyGroup ? keyStats : sourceTable;
	const breakdownTimestamp =
		"hourTimestamp" in breakdownTable
			? breakdownTable.hourTimestamp
			: breakdownTable.dayTimestamp;
	const breakdownSums = byKeyGroup ? metricSumsFor(keyStats) : metricSums;
	const breakdownDateExpr = byKeyGroup
		? dateExprFor(breakdownTimestamp)
		: dateExpr;
	const breakdownFilter = byKeyGroup
		? and(
				gte(breakdownTimestamp, startDate),
				hourly
					? lt(breakdownTimestamp, endDate)
					: lte(breakdownTimestamp, endDate),
				...(mode === "total" ? [] : [eq(keyStats.usedMode, mode)]),
				...(kind === "all" ? [] : [eq(keyStats.orgKind, kind)]),
				...(byKey ? [inArray(keyStats.providerKeyId, providerKeyIds)] : []),
				...(provider ? [eq(keyStats.usedProvider, provider)] : []),
			)
		: scopeFilter;

	// Group coarser model views in SQL instead of transferring every mapping.
	const breakdownColumn = byKeyGroup
		? keyStats.providerKeyId
		: groupBy === "model"
			? modelBreakdownSql(modelTable, modelView)
			: groupBy === "mode"
				? sourceTable.usedMode
				: groupBy === "kind"
					? sourceTable.orgKind
					: sourceStats.source;

	const canonicalKey =
		groupBy === "model" && modelView === "mapping"
			? sql<string | null>`min(${modelBreakdownSql(modelTable, "canonical")})`
			: sql<string | null>`null`;

	const compositionSums = {
		requestCount: metricSums.requestCount,
		cost: metricSums.cost,
		totalTokens: metricSums.totalTokens,
	};
	// Separate full-metric summaries allow PostgreSQL's parallel aggregation.
	const [
		timeseriesRows,
		breakdownRows,
		timeseriesBreakdownRows,
		compositionRows,
	] = await Promise.all([
		db
			.select({ date: dateExpr, ...metricSums })
			.from(sourceTable)
			.where(scopeFilter)
			.groupBy(timestamp),
		db
			.select({ dimension: breakdownColumn, canonicalKey, ...breakdownSums })
			.from(breakdownTable)
			.where(breakdownFilter)
			.groupBy(breakdownColumn),
		includeTimeseriesBreakdown
			? db
					.select({
						date: breakdownDateExpr,
						dimension: breakdownColumn,
						requestCount: breakdownSums.requestCount,
						cost: breakdownSums.cost,
						totalTokens: breakdownSums.totalTokens,
					})
					.from(breakdownTable)
					.where(breakdownFilter)
					.groupBy(breakdownTimestamp, breakdownColumn)
			: Promise.resolve([]),
		// Both composition panels share this small mode × kind matrix. Each
		// panel ignores its own filter while retaining the other dimension.
		db
			.select({
				mode: sourceTable.usedMode,
				kind: sourceTable.orgKind,
				...compositionSums,
			})
			.from(sourceTable)
			.where(
				and(
					rangeFilter,
					...keyFilter,
					or(
						kind === "all" ? sql`true` : eq(sourceTable.orgKind, kind),
						mode === "total" ? sql`true` : eq(sourceTable.usedMode, mode),
					),
				),
			)
			.groupBy(sourceTable.usedMode, sourceTable.orgKind),
	]);

	const timeseriesMap = new Map<
		string,
		z.infer<typeof globalStatsTimeseriesPointSchema>
	>();
	for (const row of timeseriesRows) {
		timeseriesMap.set(row.date, {
			date: row.date,
			...toBreakdownMetrics(row),
		});
	}

	const totals = emptyGlobalStatsMetrics();

	const timeseries: z.infer<typeof globalStatsTimeseriesPointSchema>[] = [];
	const bucketCount = hourly ? 24 : days;
	const bucketMs = hourly ? hourMs : dayMs;
	for (let i = 0; i < bucketCount; i++) {
		const cur = new Date(startDate.getTime() + i * bucketMs); // eslint-disable-line no-mixed-operators
		const dateStr = hourly
			? cur.toISOString()
			: cur.toISOString().split("T")[0];
		const point = timeseriesMap.get(dateStr) ?? {
			date: dateStr,
			...emptyGlobalStatsMetrics(),
		};
		timeseries.push(point);
		for (const key of GLOBAL_STATS_METRIC_KEYS) {
			totals[key] += point[key];
		}
	}

	const breakdown: z.infer<typeof globalStatsBreakdownItemSchema>[] =
		breakdownRows.map((row) => ({
			...toBreakdownMetrics(row),
			key: row.dimension ?? "unknown",
			label: globalStatsDimensionLabel(groupBy, row.dimension ?? "unknown"),
			canonicalKey: row.canonicalKey ?? undefined,
		}));
	const timeseriesBreakdown = timeseriesBreakdownRows.map((row) => ({
		date: row.date,
		key: row.dimension ?? "unknown",
		label: globalStatsDimensionLabel(groupBy, row.dimension ?? "unknown"),
		requestCount: Number(row.requestCount),
		cost: Number(row.cost),
		totalTokens: Number(row.totalTokens),
	}));

	// Env-var credentials carry no provider key, so their traffic is the full
	// table minus every key. A lagging per-credential rollup briefly inflates it.
	if (byKeyGroup && !byKey) {
		const label = globalStatsDimensionLabel(
			groupBy,
			GLOBAL_STATS_NO_PROVIDER_KEY,
		);
		const rest = subtractGlobalStatsMetrics(
			GLOBAL_STATS_METRIC_KEYS,
			totals,
			breakdown,
		);
		if (rest.requestCount > 0) {
			breakdown.push({ ...rest, key: GLOBAL_STATS_NO_PROVIDER_KEY, label });
		}
		const keyedByDate = new Map<string, typeof timeseriesBreakdown>();
		for (const row of timeseriesBreakdown) {
			const rows = keyedByDate.get(row.date) ?? [];
			rows.push(row);
			keyedByDate.set(row.date, rows);
		}
		for (const point of includeTimeseriesBreakdown ? timeseries : []) {
			const restPoint = subtractGlobalStatsMetrics(
				["requestCount", "cost", "totalTokens"] as const,
				point,
				keyedByDate.get(point.date) ?? [],
			);
			if (restPoint.requestCount > 0) {
				timeseriesBreakdown.push({
					...restPoint,
					date: point.date,
					key: GLOBAL_STATS_NO_PROVIDER_KEY,
					label,
				});
			}
		}
	}
	breakdown.sort(
		(a, b) => b.requestCount - a.requestCount || a.key.localeCompare(b.key),
	);

	const compositionFor = (dimension: "mode" | "kind") => {
		const rows = new Map<
			string,
			{ requestCount: number; cost: Decimal; totalTokens: number }
		>();
		for (const row of compositionRows) {
			if (
				dimension === "mode"
					? kind !== "all" && row.kind !== kind
					: mode !== "total" && row.mode !== mode
			) {
				continue;
			}
			const key = row[dimension] ?? "unknown";
			const item = rows.get(key) ?? {
				requestCount: 0,
				cost: new Decimal(0),
				totalTokens: 0,
			};
			item.requestCount += Number(row.requestCount);
			item.cost = item.cost.plus(row.cost);
			item.totalTokens += Number(row.totalTokens);
			rows.set(key, item);
		}
		return Array.from(rows, ([key, item]) => ({
			...item,
			key,
			label: globalStatsDimensionLabel(dimension, key),
			cost: item.cost.toNumber(),
		})).sort(
			(a, b) => b.requestCount - a.requestCount || a.key.localeCompare(b.key),
		);
	};

	return c.json({
		granularity: hourly ? ("hour" as const) : ("day" as const),
		timeZone: "UTC" as const,
		start: hourly
			? startDate.toISOString()
			: startDate.toISOString().split("T")[0],
		end: hourly ? endDate.toISOString() : endDate.toISOString().split("T")[0],
		groupBy,
		modelView,
		mode,
		kind,
		providerKeyIds,
		provider,
		totals,
		composition: {
			byMode: compositionFor("mode"),
			byKind: compositionFor("kind"),
		},
		timeseries,
		timeseriesBreakdown,
		breakdown,
	});
});

const globalStatsProviderKeySchema = z
	.object({
		id: z.string(),
		provider: z.string(),
		name: z.string().nullable(),
		description: z.string().nullable(),
		comment: z.string().nullable(),
		tokenMasked: z.string().nullable(),
		managed: z.boolean(),
		variant: z.string(),
		region: z.string().nullable(),
		status: z.string().nullable(),
		organizationId: z.string().nullable(),
		organizationName: z.string().nullable(),
		requestCount: z.number(),
		cost: z.number(),
	})
	.openapi({});

const globalStatsListQuerySchema = z.object({
	range: globalStatsRangeSchema.default("30d").optional(),
	from: globalStatsDateSchema.optional(),
	to: globalStatsDateSchema.optional(),
	mode: globalStatsModeSchema.default("total").optional(),
	kind: globalStatsKindSchema.default("all").optional(),
});

function globalStatsHourlyRange() {
	const end = new Date();
	end.setUTCMinutes(0, 0, 0);
	const dayMs = 24 * 60 * 60 * 1000;
	const start = new Date(end.getTime() - dayMs);
	return { start, end };
}

// Range, mode and kind filters shared by the Global Stats filter pickers.
function globalStatsListFilters(
	stats:
		| typeof globalModelStats
		| typeof globalProviderKeyModelStats
		| typeof globalHourlyModelStats
		| typeof globalHourlyProviderKeyModelStats,
	query: z.infer<typeof globalStatsListQuerySchema>,
) {
	const dayMs = 24 * 60 * 60 * 1000;
	const filters = [];
	const timestamp =
		"hourTimestamp" in stats ? stats.hourTimestamp : stats.dayTimestamp;
	if (query.from && query.to) {
		const [start, end] = [query.from, query.to].sort();
		filters.push(
			gte(timestamp, new Date(start + "T00:00:00Z")),
			lte(timestamp, new Date(end + "T00:00:00Z")),
		);
	} else if (query.range === "24h") {
		const { start, end } = globalStatsHourlyRange();
		filters.push(gte(timestamp, start), lt(timestamp, end));
	} else if (query.range !== "all") {
		const rangeDays: Record<"7d" | "30d" | "90d" | "365d", number> = {
			"7d": 7,
			"30d": 30,
			"90d": 90,
			"365d": 365,
		};
		const end = new Date();
		end.setUTCHours(0, 0, 0, 0);
		const start = new Date(
			end.getTime() - (rangeDays[query.range ?? "30d"] - 1) * dayMs, // eslint-disable-line no-mixed-operators
		);
		filters.push(gte(timestamp, start));
	}
	if (query.mode && query.mode !== "total") {
		filters.push(eq(stats.usedMode, query.mode));
	}
	if (query.kind && query.kind !== "all") {
		filters.push(eq(stats.orgKind, query.kind));
	}
	return filters;
}

const getGlobalStatsProviders = createRoute({
	method: "get",
	path: "/global-stats/providers",
	request: {
		query: globalStatsListQuerySchema,
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						providers: z.array(
							z
								.object({
									provider: z.string(),
									requestCount: z.number(),
									cost: z.number(),
								})
								.openapi({}),
						),
					}),
				},
			},
			description:
				"Providers that served traffic in the range, highest spend first.",
		},
	},
});

admin.openapi(getGlobalStatsProviders, async (c) => {
	const query = c.req.valid("query");
	const stats =
		query.range === "24h" && !query.from && !query.to
			? globalHourlyModelStats
			: globalModelStats;
	const filters = globalStatsListFilters(stats, query);
	const cost = sumMoney(stats.cost, "cost");
	const rows = await db
		.select({
			provider: stats.usedProvider,
			requestCount:
				sql<number>`COALESCE(SUM(${stats.requestCount}), 0)::float8`.as(
					"requestCount",
				),
			cost,
		})
		.from(stats)
		.where(filters.length ? and(...filters) : undefined)
		.groupBy(stats.usedProvider)
		.orderBy(desc(cost));

	return c.json({
		providers: rows.map((row) => ({
			provider: row.provider,
			requestCount: Number(row.requestCount),
			cost: Number(row.cost),
		})),
	});
});

const getGlobalStatsProviderKeys = createRoute({
	method: "get",
	path: "/global-stats/provider-keys",
	request: {
		query: globalStatsListQuerySchema.extend({
			// Only credentials that served traffic for this provider.
			provider: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						providerKeys: z.array(globalStatsProviderKeySchema),
					}),
				},
			},
			description:
				"Provider credentials that served attributed traffic in the range, highest spend first.",
		},
	},
});

admin.openapi(getGlobalStatsProviderKeys, async (c) => {
	const query = c.req.valid("query");
	const stats =
		query.range === "24h" && !query.from && !query.to
			? globalHourlyProviderKeyModelStats
			: globalProviderKeyModelStats;
	const filters = globalStatsListFilters(stats, query);
	if (query.provider) {
		filters.push(eq(stats.usedProvider, query.provider));
	}

	const cost = sumMoney(stats.cost, "cost");
	const rows = await db
		.select({
			id: tables.providerKey.id,
			provider: tables.providerKey.provider,
			name: tables.providerKey.name,
			description: tables.providerKey.description,
			comment: tables.providerKey.comment,
			tokenMasked: tables.providerKey.tokenMasked,
			managed: tables.providerKey.managed,
			variant: tables.providerKey.variant,
			region: tables.providerKey.region,
			status: tables.providerKey.status,
			organizationId: tables.providerKey.organizationId,
			organizationName: tables.organization.name,
			requestCount:
				sql<number>`COALESCE(SUM(${stats.requestCount}), 0)::float8`.as(
					"requestCount",
				),
			cost,
		})
		.from(stats)
		.innerJoin(
			tables.providerKey,
			eq(stats.providerKeyId, tables.providerKey.id),
		)
		.leftJoin(
			tables.organization,
			eq(tables.providerKey.organizationId, tables.organization.id),
		)
		.where(filters.length ? and(...filters) : undefined)
		.groupBy(tables.providerKey.id, tables.organization.name)
		.orderBy(desc(cost));

	return c.json({
		providerKeys: rows.map((row) => ({
			...row,
			requestCount: Number(row.requestCount),
			cost: Number(row.cost),
		})),
	});
});

const GLOBAL_STATS_MODE_LABELS: Record<string, string> = {
	credits: "Credits",
	"api-keys": "BYOK",
	unknown: "Unattributed",
};

// "default" is the plain pay-as-you-go org kind; it reads as PAYG everywhere
// user-facing because "default" says nothing about how the traffic is paid for.
const GLOBAL_STATS_KIND_LABELS: Record<string, string> = {
	default: "PAYG",
	devpass: "DevPass",
	chat: "Chat",
	unknown: "Unattributed",
};

function globalStatsDimensionLabel(dimension: string, key: string): string {
	if (dimension === "mode") {
		return GLOBAL_STATS_MODE_LABELS[key] ?? key;
	}
	if (dimension === "kind") {
		return GLOBAL_STATS_KIND_LABELS[key] ?? key;
	}
	if (dimension === "providerKey" && key === GLOBAL_STATS_NO_PROVIDER_KEY) {
		return "No provider key (env-var credentials)";
	}
	return key;
}

// `total` minus every part, per metric, floored at zero against float drift.
function subtractGlobalStatsMetrics<K extends string>(
	keys: readonly K[],
	total: Record<K, number>,
	parts: readonly Record<K, number>[],
): Record<K, number> {
	return Object.fromEntries(
		keys.map((key) => [
			key,
			Decimal.max(
				parts.reduce(
					(rest, part) => rest.minus(part[key]),
					new Decimal(total[key]),
				),
				0,
			).toNumber(),
		]),
	) as Record<K, number>;
}

function toBreakdownMetrics(
	row: Record<keyof GlobalStatsRowMetrics, number | string>,
): GlobalStatsRowMetrics {
	return Object.fromEntries(
		GLOBAL_STATS_METRIC_KEYS.map((key) => [key, Number(row[key])]),
	) as GlobalStatsRowMetrics;
}

// `Date.parse` rolls impossible days over instead of rejecting them
// ("2026-02-30" becomes March 2), so round-trip the parsed date and refuse
// anything that did not survive unchanged.
function parseUsageWindowDay(value: string, boundary: "from" | "to"): Date {
	const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value)
		? new Date(value + "T00:00:00.000Z")
		: new Date(Number.NaN);
	if (
		Number.isNaN(parsed.getTime()) ||
		parsed.toISOString().slice(0, 10) !== value
	) {
		throw new HTTPException(400, {
			message: `Invalid ${boundary} date (expected YYYY-MM-DD)`,
		});
	}
	return parsed;
}

admin.openapi(getOrganizations, async (c) => {
	const query = c.req.valid("query");
	const limit = query.limit ?? 50;
	const offset = query.offset ?? 0;
	const search = query.search;
	const sortBy = query.sortBy ?? "createdAt";
	const sortOrder = query.sortOrder ?? "desc";

	// Usage window for the spend/request/token aggregates. Omitting both dates
	// means all time; supplying only one is rejected rather than silently
	// widening back to all time.
	let usageStartDate: Date | undefined;
	let usageEndDate: Date | undefined;
	if (Boolean(query.from) !== Boolean(query.to)) {
		throw new HTTPException(400, {
			message: "Both from and to are required to narrow the usage window",
		});
	}
	if (query.from && query.to) {
		usageStartDate = parseUsageWindowDay(query.from, "from");
		usageEndDate = parseUsageWindowDay(query.to, "to");
		usageEndDate.setUTCHours(23, 59, 59, 999);
	}

	const searchFilter = buildOrganizationSearchFilter(search);

	const orderFn = sortOrder === "asc" ? asc : desc;

	// All-time pay-as-you-go credits per org: top-ups (incl. a DevPass org's
	// PAYG top-ups) net of their refunds. Excludes DevPass/Chat Plan virtual
	// credits, gifts, and end-user wallet rows. Refunds of non-top-up charges
	// carry a zero creditAmount, so including every credit_refund is safe.
	const creditsForOrganizations = (organizationIds?: string[]) =>
		db
			.select({
				organizationId: tables.transaction.organizationId,
				total:
					sql<string>`COALESCE(SUM(CAST(${tables.transaction.creditAmount} AS NUMERIC)), 0)`.as(
						"total",
					),
			})
			.from(tables.transaction)
			.where(
				and(
					eq(tables.transaction.status, "completed"),
					organizationIds
						? inArray(tables.transaction.organizationId, organizationIds)
						: undefined,
					inArray(tables.transaction.type, [
						"credit_topup",
						"credit_manual_payment",
						"credit_refund",
					]),
				),
			)
			.groupBy(tables.transaction.organizationId)
			.as("all_time_credits");

	// All-time subscription value per org: completed DevPass and Chat Plan
	// subscription payments (`amount` = dollars charged), net of refunds against
	// them. Deduplicated per invoice because the first invoice of a subscription
	// writes both a `*_start` and a `*_renewal` row. Legacy `subscription_*`
	// rows only count on DevPass orgs, since non-personal org Pro subs still
	// write them. One-time Reset Pass purchases are not subscriptions.
	const subscriptionPaymentTypes = [
		...DEV_PLAN_SUBSCRIPTION_TX_TYPES,
		...LEGACY_DEV_PLAN_TX_TYPES,
		...CHAT_PLAN_TX_TYPES,
	];
	const subscriptionPaymentFilter = (tx: typeof tables.transaction) =>
		or(
			inArray(tx.type, [
				...DEV_PLAN_SUBSCRIPTION_TX_TYPES,
				...CHAT_PLAN_TX_TYPES,
			]),
			and(
				inArray(tx.type, [...LEGACY_DEV_PLAN_TX_TYPES]),
				eq(tables.organization.kind, "devpass"),
			),
		)!;
	const subscriptionRefundOriginalTx = aliasedTable(
		tables.transaction,
		"subscription_refund_original_tx",
	);
	const subscriptionValueForOrganizations = (organizationIds?: string[]) =>
		db
			.select({
				organizationId: tables.transaction.organizationId,
				total:
					sql<string>`COALESCE(SUM(CASE WHEN ${tables.transaction.type} IN (${sql.join(
						REFUND_TRANSACTION_TYPES.map((t) => sql`${t}`),
						sql`, `,
					)}) THEN -CAST(${tables.transaction.amount} AS NUMERIC) ELSE CAST(${tables.transaction.amount} AS NUMERIC) END), 0)`.as(
						"total",
					),
			})
			.from(tables.transaction)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.leftJoin(
				subscriptionRefundOriginalTx,
				eq(
					tables.transaction.relatedTransactionId,
					subscriptionRefundOriginalTx.id,
				),
			)
			.where(
				and(
					eq(tables.transaction.status, "completed"),
					isNotNull(tables.transaction.amount),
					organizationIds
						? inArray(tables.transaction.organizationId, organizationIds)
						: undefined,
					or(
						and(
							subscriptionPaymentFilter(tables.transaction),
							firstRowPerInvoiceFilter(subscriptionPaymentTypes),
						),
						and(
							inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
							subscriptionPaymentFilter(subscriptionRefundOriginalTx),
						),
					),
				),
			)
			.groupBy(tables.transaction.organizationId)
			.as("subscription_value");

	// Subquery for usage totals (cost, requests, tokens) per org, scoped to the
	// selected window.
	const usageForOrganizations = (organizationIds?: string[]) =>
		db
			.select({
				organizationId: tables.project.organizationId,
				total:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.cost} AS NUMERIC)), 0)`.as(
						"total_spent",
					),
				creditsTotal:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
						"credits_spent",
					),
				apiKeysTotal:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.apiKeysCost} AS NUMERIC)), 0)`.as(
						"api_keys_spent",
					),
				requestsTotal:
					sql<string>`COALESCE(SUM(${projectHourlyStats.requestCount}), 0)`.as(
						"total_requests",
					),
				tokensTotal:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.totalTokens} AS NUMERIC)), 0)`.as(
						"total_tokens",
					),
			})
			.from(projectHourlyStats)
			.innerJoin(
				tables.project,
				eq(projectHourlyStats.projectId, tables.project.id),
			)
			.where(
				and(
					organizationIds
						? inArray(tables.project.organizationId, organizationIds)
						: undefined,
					usageStartDate
						? gte(projectHourlyStats.hourTimestamp, usageStartDate)
						: undefined,
					usageEndDate
						? lte(projectHourlyStats.hourTimestamp, usageEndDate)
						: undefined,
				),
			)
			.groupBy(tables.project.organizationId)
			.as("total_spent");

	const allTimeCredits = creditsForOrganizations();
	const allTimeSubscriptionValue = subscriptionValueForOrganizations();
	const totalSpentSub = usageForOrganizations();

	const whereClause = and(
		searchFilter,
		query.kind ? eq(tables.organization.kind, query.kind) : undefined,
		query.plan ? eq(tables.organization.plan, query.plan) : undefined,
		query.trialActive
			? eq(tables.organization.isTrialActive, query.trialActive === "true")
			: undefined,
		query.minSpent
			? sql`COALESCE(CAST(${totalSpentSub.total} AS NUMERIC), 0) >= ${query.minSpent}`
			: undefined,
	);

	let countQuery = db
		.select({
			count: sql<number>`COUNT(*)`.as("count"),
			totalCredits:
				sql<string>`COALESCE(SUM(CAST(${tables.organization.credits} AS NUMERIC)), 0)`.as(
					"totalCredits",
				),
		})
		.from(tables.organization)
		.$dynamic();
	if (query.minSpent) {
		countQuery = countQuery.leftJoin(
			totalSpentSub,
			eq(tables.organization.id, totalSpentSub.organizationId),
		);
	}

	const sortColumnMap = {
		name: tables.organization.name,
		billingEmail: tables.organization.billingEmail,
		kind: tables.organization.kind,
		plan: tables.organization.plan,
		devPlan: tables.organization.devPlan,
		credits: tables.organization.credits,
		createdAt: tables.organization.createdAt,
		status: tables.organization.status,
		totalCreditsAllTime: sql`COALESCE(CAST(${allTimeCredits.total} AS NUMERIC), 0)`,
		totalSubscriptionValue: sql`COALESCE(CAST(${allTimeSubscriptionValue.total} AS NUMERIC), 0)`,
		totalSpent: sql`COALESCE(CAST(${totalSpentSub.total} AS NUMERIC), 0)`,
		totalRequests: sql`COALESCE(CAST(${totalSpentSub.requestsTotal} AS NUMERIC), 0)`,
		totalTokens: sql`COALESCE(CAST(${totalSpentSub.tokensTotal} AS NUMERIC), 0)`,
	} as const;

	const sortColumn = sortColumnMap[sortBy];

	// A search for a user or domain usually matches several orgs; the
	// enterprise one is almost always the one being looked for.
	const searchOrderBy = searchFilter
		? [desc(sql`${tables.organization.plan} = 'enterprise'`)]
		: [];

	// Only aggregates that affect filtering or ordering belong before pagination.
	let pageQuery = db
		.select({ id: tables.organization.id })
		.from(tables.organization)
		.$dynamic();
	if (
		query.minSpent ||
		["totalSpent", "totalRequests", "totalTokens"].includes(sortBy)
	) {
		pageQuery = pageQuery.leftJoin(
			totalSpentSub,
			eq(tables.organization.id, totalSpentSub.organizationId),
		);
	}
	if (sortBy === "totalCreditsAllTime") {
		pageQuery = pageQuery.leftJoin(
			allTimeCredits,
			eq(tables.organization.id, allTimeCredits.organizationId),
		);
	}
	if (sortBy === "totalSubscriptionValue") {
		pageQuery = pageQuery.leftJoin(
			allTimeSubscriptionValue,
			eq(tables.organization.id, allTimeSubscriptionValue.organizationId),
		);
	}
	const [[countResult], page] = await Promise.all([
		countQuery.where(whereClause),
		pageQuery
			.where(whereClause)
			.orderBy(
				...searchOrderBy,
				orderFn(sortColumn),
				asc(tables.organization.id),
			)
			.limit(limit)
			.offset(offset),
	]);
	const total = Number(countResult?.count ?? 0);
	const totalCredits = String(countResult?.totalCredits ?? "0");
	const organizationIds = page.map((org) => org.id);
	if (!organizationIds.length) {
		return c.json({ organizations: [], total, totalCredits, limit, offset });
	}
	const pageCredits = creditsForOrganizations(organizationIds);
	const pageSubscriptionValue =
		subscriptionValueForOrganizations(organizationIds);
	const pageUsage = usageForOrganizations(organizationIds);
	const ownerSub = buildOrganizationOwnerSubquery(organizationIds);

	const organizations = await db
		.select({
			id: tables.organization.id,
			name: tables.organization.name,
			billingEmail: tables.organization.billingEmail,
			kind: tables.organization.kind,
			plan: tables.organization.plan,
			devPlan: tables.organization.devPlan,
			planExpiresAt: tables.organization.planExpiresAt,
			planStartedAt: tables.organization.planStartedAt,
			isTrialActive: tables.organization.isTrialActive,
			trialStartDate: tables.organization.trialStartDate,
			trialEndDate: tables.organization.trialEndDate,
			credits: tables.organization.credits,
			createdAt: tables.organization.createdAt,
			status: tables.organization.status,
			riskFlagged: tables.organization.riskFlagged,
			totalCreditsAllTime: sql<string>`COALESCE(${pageCredits.total}, '0')`.as(
				"totalCreditsAllTime",
			),
			totalSubscriptionValue:
				sql<string>`COALESCE(${pageSubscriptionValue.total}, '0')`.as(
					"totalSubscriptionValue",
				),
			totalSpent: sql<string>`COALESCE(${pageUsage.total}, '0')`.as(
				"totalSpent",
			),
			totalCreditsSpent:
				sql<string>`COALESCE(${pageUsage.creditsTotal}, '0')`.as(
					"totalCreditsSpent",
				),
			totalApiKeysSpent:
				sql<string>`COALESCE(${pageUsage.apiKeysTotal}, '0')`.as(
					"totalApiKeysSpent",
				),
			totalRequests: sql<string>`COALESCE(${pageUsage.requestsTotal}, '0')`.as(
				"totalRequests",
			),
			totalTokens: sql<string>`COALESCE(${pageUsage.tokensTotal}, '0')`.as(
				"totalTokens",
			),
			ownerUserId: ownerSub.userId,
			ownerName: ownerSub.userName,
			ownerEmail: ownerSub.userEmail,
		})
		.from(tables.organization)
		.leftJoin(
			pageCredits,
			eq(tables.organization.id, pageCredits.organizationId),
		)
		.leftJoin(
			pageSubscriptionValue,
			eq(tables.organization.id, pageSubscriptionValue.organizationId),
		)
		.leftJoin(pageUsage, eq(tables.organization.id, pageUsage.organizationId))
		.leftJoin(ownerSub, eq(tables.organization.id, ownerSub.organizationId))
		.where(inArray(tables.organization.id, organizationIds));
	const pageOrder = new Map(organizationIds.map((id, index) => [id, index]));
	organizations.sort((a, b) => pageOrder.get(a.id)! - pageOrder.get(b.id)!);

	return c.json({
		organizations: organizations.map((org) => ({
			id: org.id,
			name: org.name,
			billingEmail: org.billingEmail,
			kind: org.kind,
			plan: org.plan,
			devPlan: org.devPlan,
			planExpiresAt: org.planExpiresAt?.toISOString() ?? null,
			planStartedAt: org.planStartedAt?.toISOString() ?? null,
			isTrialActive: org.isTrialActive,
			trialStartDate: org.trialStartDate?.toISOString() ?? null,
			trialEndDate: org.trialEndDate?.toISOString() ?? null,
			credits: String(org.credits),
			totalCreditsAllTime: String(org.totalCreditsAllTime ?? "0"),
			totalSubscriptionValue: String(org.totalSubscriptionValue ?? "0"),
			totalSpent: String(org.totalSpent ?? "0"),
			totalCreditsSpent: String(org.totalCreditsSpent ?? "0"),
			totalApiKeysSpent: String(org.totalApiKeysSpent ?? "0"),
			totalRequests: Number(org.totalRequests ?? 0),
			totalTokens: Number(org.totalTokens ?? 0),
			createdAt: org.createdAt.toISOString(),
			status: org.status,
			riskFlagged: org.riskFlagged,
			ownerUserId: org.ownerUserId ?? null,
			ownerName: org.ownerName ?? null,
			ownerEmail: org.ownerEmail ?? null,
		})),
		total,
		totalCredits,
		limit,
		offset,
	});
});

admin.openapi(getOrganizationMetrics, async (c) => {
	const { orgId } = c.req.valid("param");
	const query = c.req.valid("query");
	const windowParam = query.window ?? "1d";

	// Fetch organization
	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const now = new Date();
	const windowHours: Record<string, number> = {
		"1h": 1,
		"4h": 4,
		"12h": 12,
		"1d": 24,
		"7d": 7 * 24,
		"30d": 30 * 24,
		"90d": 90 * 24,
		"365d": 365 * 24,
	};
	const hours = windowHours[windowParam] ?? 24;
	// eslint-disable-next-line no-mixed-operators
	const startDate = new Date(now.getTime() - hours * 60 * 60 * 1000);

	const loadProjectUsage = async () => {
		const projects = await db
			.select({ id: tables.project.id })
			.from(tables.project)
			.where(eq(tables.project.organizationId, orgId));
		const projectIds = projects.map((p) => p.id);
		if (projectIds.length === 0) {
			return null;
		}

		// Query aggregated project stats for totals
		const totalsQuery = db
			.select({
				totalRequests:
					sql<number>`COALESCE(SUM(${projectHourlyStats.requestCount}), 0)`.as(
						"totalRequests",
					),
				...modeSplitFields(projectHourlyStats),
				inputTokens:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.inputTokens} AS NUMERIC)), 0)`.as(
						"inputTokens",
					),
				outputTokens:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.outputTokens} AS NUMERIC)), 0)`.as(
						"outputTokens",
					),
				cachedTokens:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.cachedTokens} AS NUMERIC)), 0)`.as(
						"cachedTokens",
					),
				cacheWriteTokens:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.cacheWriteTokens} AS NUMERIC)), 0)`.as(
						"cacheWriteTokens",
					),
				totalTokens:
					sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.totalTokens} AS NUMERIC)), 0)`.as(
						"totalTokens",
					),
				totalCost:
					sql<number>`COALESCE(SUM(cast(${projectHourlyStats.cost} as double precision)), 0)`.as(
						"totalCost",
					),
				inputCost:
					sql<number>`COALESCE(SUM(cast(${projectHourlyStats.inputCost} as double precision)), 0)`.as(
						"inputCost",
					),
				outputCost:
					sql<number>`COALESCE(SUM(cast(${projectHourlyStats.outputCost} as double precision)), 0)`.as(
						"outputCost",
					),
				discountSavings:
					sql<number>`COALESCE(SUM(cast(${projectHourlyStats.discountSavings} as double precision)), 0)`.as(
						"discountSavings",
					),
				cachedInputCost:
					sql<number>`COALESCE(SUM(cast(${projectHourlyStats.cachedInputCost} as double precision)), 0)`.as(
						"cachedInputCost",
					),
				cacheWriteInputCost:
					sql<number>`COALESCE(SUM(cast(${projectHourlyStats.cacheWriteInputCost} as double precision)), 0)`.as(
						"cacheWriteInputCost",
					),
				dataStorageCost:
					sql<number>`COALESCE(SUM(cast(${projectHourlyStats.dataStorageCost} as double precision)), 0)`.as(
						"dataStorageCost",
					),
			})
			.from(projectHourlyStats)
			.where(
				and(
					inArray(projectHourlyStats.projectId, projectIds),
					gte(projectHourlyStats.hourTimestamp, startDate),
					lt(projectHourlyStats.hourTimestamp, now),
				),
			);

		// Query model stats for most used model (by cost)
		const modelRowsQuery = db
			.select({
				usedModel: projectHourlyModelStats.usedModel,
				usedProvider: projectHourlyModelStats.usedProvider,
				totalCost:
					sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`.as(
						"totalCost",
					),
			})
			.from(projectHourlyModelStats)
			.where(
				and(
					inArray(projectHourlyModelStats.projectId, projectIds),
					gte(projectHourlyModelStats.hourTimestamp, startDate),
					lt(projectHourlyModelStats.hourTimestamp, now),
				),
			)
			.groupBy(
				projectHourlyModelStats.usedModel,
				projectHourlyModelStats.usedProvider,
			);

		const [[totals], modelRows] = await Promise.all([
			totalsQuery,
			modelRowsQuery,
		]);
		return { totals, modelRows };
	};

	const topUpTypes = ["credit_topup", "credit_manual_payment"] as const;
	const allTimeTopUpsQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				eq(tables.transaction.status, "completed"),
				inArray(tables.transaction.type, topUpTypes),
				sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
			),
		);

	// Refunds net out only against the top-ups counted above.
	const refundedTopUp = aliasedTable(tables.transaction, "refunded_topup");
	const topUpRefundsQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.innerJoin(
			refundedTopUp,
			eq(tables.transaction.relatedTransactionId, refundedTopUp.id),
		)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				eq(refundedTopUp.organizationId, orgId),
				eq(refundedTopUp.status, "completed"),
				inArray(refundedTopUp.type, topUpTypes),
				sql`CAST(${refundedTopUp.amount} AS NUMERIC) > 0`,
			),
		);
	const giftedQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.creditAmount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				eq(tables.transaction.status, "completed"),
				eq(tables.transaction.type, "credit_gift"),
			),
		);

	const [
		usage,
		qualifyingSpendUsd,
		contentFilterSettings,
		[allTimeTopUpsRow],
		[topUpRefundsRow],
		[giftedRow],
	] = await Promise.all([
		loadProjectUsage(),
		getOrgTierQualifyingSpendUsd(orgId),
		getContentFilterSettings(),
		allTimeTopUpsQuery,
		topUpRefundsQuery,
		giftedQuery,
	]);

	let totalRequests = 0;
	let totalTokens = 0;
	let totalCost = 0;
	let creditsRequestCount = 0;
	let apiKeysRequestCount = 0;
	let creditsCost = 0;
	let apiKeysCost = 0;
	let inputTokens = 0;
	let inputCost = 0;
	let outputTokens = 0;
	let outputCost = 0;
	let cachedTokens = 0;
	let cachedCost = 0;
	let cacheWriteTokens = 0;
	let cacheWriteCost = 0;
	let dataStorageCost = 0;
	let discountSavings = 0;
	let mostUsedModel: string | null = null;
	let mostUsedProvider: string | null = null;
	let mostUsedModelCost = 0;

	if (usage) {
		const { totals, modelRows } = usage;
		if (totals) {
			totalRequests = Number(totals.totalRequests) || 0;
			totalTokens = Number(totals.totalTokens) || 0;
			totalCost = Number(totals.totalCost) || 0;
			creditsRequestCount = Number(totals.creditsRequestCount) || 0;
			apiKeysRequestCount = Number(totals.apiKeysRequestCount) || 0;
			creditsCost = Number(totals.creditsCost) || 0;
			apiKeysCost = Number(totals.apiKeysCost) || 0;
			inputTokens = Number(totals.inputTokens) || 0;
			inputCost = Number(totals.inputCost) || 0;
			outputTokens = Number(totals.outputTokens) || 0;
			outputCost = Number(totals.outputCost) || 0;
			cachedTokens = Number(totals.cachedTokens) || 0;
			cachedCost = Number(totals.cachedInputCost) || 0;
			cacheWriteTokens = Number(totals.cacheWriteTokens) || 0;
			cacheWriteCost = Number(totals.cacheWriteInputCost) || 0;
			dataStorageCost = Number(totals.dataStorageCost) || 0;
			discountSavings = Number(totals.discountSavings) || 0;
		}

		const top = topMappingByCost(modelRows);
		if (top) {
			mostUsedModel = top.model;
			mostUsedProvider = top.provider;
			mostUsedModelCost = top.cost;
		}
	}

	const trustTierResolved = getOrgSpendTier(org, qualifyingSpendUsd);
	const orgPlanClass = getPlanClass(org);
	const trustTier = {
		exempt:
			org.plan === "enterprise"
				? ("enterprise" as const)
				: orgPlanClass === "dev"
					? ("dev" as const)
					: orgPlanClass === "chat"
						? ("chat" as const)
						: ("none" as const),
		tier: trustTierResolved.tier,
		overridden: resolveTrustTierOverride(org) !== null,
		accountAgeDays: Math.floor(
			(Date.now() - org.createdAt.getTime()) / 86_400_000,
		),
		qualifyingSpendUsd: Math.round(qualifyingSpendUsd * 100) / 100,
		rpmMultiplier: trustTierResolved.rpmMultiplier,
		dailyCapUsd: trustTierResolved.dailyCapUsd,
		monthlyCapUsd: trustTierResolved.monthlyCapUsd,
		topUpDailyCapUsd: trustTierResolved.topUpDailyCapUsd,
	};
	const contentFilterTierResolved = getOrgContentFilterTier(
		org,
		qualifyingSpendUsd,
	);
	const contentFilterTier = {
		exempt:
			org.plan === "enterprise" && !contentFilterSettings.enforceEnterprise,
		tier: contentFilterTierResolved.tier,
		overridden: contentFilterTierResolved.overridden,
		level: contentFilterTierResolved.level,
		logOnly: org.contentFilterLogOnly,
	};

	const allTimeTopUpsGross = new Decimal(allTimeTopUpsRow?.total ?? 0);
	const allTimeTopUpsNet = allTimeTopUpsGross.minus(
		new Decimal(topUpRefundsRow?.total ?? 0),
	);

	return c.json({
		organization: {
			id: org.id,
			name: org.name,
			billingEmail: org.billingEmail,
			kind: org.kind,
			plan: org.plan,
			devPlan: org.devPlan,
			planExpiresAt: org.planExpiresAt?.toISOString() ?? null,
			planStartedAt: org.planStartedAt?.toISOString() ?? null,
			isTrialActive: org.isTrialActive,
			trialStartDate: org.trialStartDate?.toISOString() ?? null,
			trialEndDate: org.trialEndDate?.toISOString() ?? null,
			seats: org.seats,
			apiKeyLimit: org.apiKeyLimit,
			projectLimit: org.projectLimit,
			enterpriseFeatures: org.enterpriseFeatures,
			credits: String(org.credits),
			createdAt: org.createdAt.toISOString(),
			status: org.status,
			riskFlagged: org.riskFlagged,
		},
		trustTier,
		contentFilterTier,
		window: windowParam,
		startDate: startDate.toISOString(),
		endDate: now.toISOString(),
		totalRequests,
		totalTokens,
		totalCost,
		creditsRequestCount,
		apiKeysRequestCount,
		creditsCost,
		apiKeysCost,
		inputTokens,
		inputCost,
		outputTokens,
		outputCost,
		cachedTokens,
		cachedCost,
		cacheWriteTokens,
		cacheWriteCost,
		dataStorageCost,
		mostUsedModel,
		mostUsedProvider,
		mostUsedModelCost,
		discountSavings,
		allTimeTopUpsGross: allTimeTopUpsGross.toString(),
		allTimeTopUpsNet: allTimeTopUpsNet.toString(),
		allTimeGiftedCredits: new Decimal(giftedRow?.total ?? 0).toString(),
	});
});

admin.openapi(getOrganizationTransactions, async (c) => {
	const { orgId } = c.req.valid("param");
	const query = c.req.valid("query");
	const limit = query.limit ?? 25;
	const offset = query.offset ?? 0;

	// Verify organization exists
	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	// Get total count
	const [countResult] = await db
		.select({
			count: sql<number>`COUNT(*)`.as("count"),
		})
		.from(tables.transaction)
		.where(eq(tables.transaction.organizationId, orgId));

	const total = Number(countResult?.count ?? 0);

	// Fetch paginated transactions for this organization
	const transactions = await db
		.select({
			id: tables.transaction.id,
			createdAt: tables.transaction.createdAt,
			type: tables.transaction.type,
			amount: tables.transaction.amount,
			creditAmount: tables.transaction.creditAmount,
			currency: tables.transaction.currency,
			status: tables.transaction.status,
			description: tables.transaction.description,
			paymentMethod: tables.transaction.paymentMethod,
			externalReference: tables.transaction.externalReference,
			stripePaymentIntentId: tables.transaction.stripePaymentIntentId,
			stripeInvoiceId: tables.transaction.stripeInvoiceId,
			stripeRefundId: tables.transaction.stripeRefundId,
		})
		.from(tables.transaction)
		.where(eq(tables.transaction.organizationId, orgId))
		.orderBy(desc(tables.transaction.createdAt))
		.limit(limit)
		.offset(offset);

	const refundedByTransactionId =
		org.kind === "devpass"
			? await sumRefundsByTransaction(
					orgId,
					transactions.map((t) => t.id),
				)
			: null;

	return c.json({
		organization: {
			id: org.id,
			name: org.name,
			billingEmail: org.billingEmail,
			kind: org.kind,
			plan: org.plan,
			devPlan: org.devPlan,
			planExpiresAt: org.planExpiresAt?.toISOString() ?? null,
			planStartedAt: org.planStartedAt?.toISOString() ?? null,
			isTrialActive: org.isTrialActive,
			trialStartDate: org.trialStartDate?.toISOString() ?? null,
			trialEndDate: org.trialEndDate?.toISOString() ?? null,
			seats: org.seats,
			apiKeyLimit: org.apiKeyLimit,
			projectLimit: org.projectLimit,
			enterpriseFeatures: org.enterpriseFeatures,
			credits: String(org.credits),
			createdAt: org.createdAt.toISOString(),
			status: org.status,
			riskFlagged: org.riskFlagged,
			legalHoldUntil: org.legalHoldUntil?.toISOString() ?? null,
			referralBonusEnabled: org.referralBonusEnabled,
			referralBonusPercent: parseReferralBonusPercent(org.referralBonusPercent),
			referralUnlocked: org.referralUnlocked,
			dataStreamsEnabled: org.dataStreamsEnabled,
			bloodGatewayEnabled: org.bloodGatewayEnabled,
			requestLogExportEnabled: org.requestLogExportEnabled,
		},
		transactions: transactions.map((t) => ({
			id: t.id,
			createdAt: t.createdAt.toISOString(),
			type: t.type,
			amount: t.amount ? String(t.amount) : null,
			creditAmount: t.creditAmount ? String(t.creditAmount) : null,
			currency: t.currency,
			status: t.status,
			description: t.description,
			paymentMethod: t.paymentMethod,
			externalReference: t.externalReference,
			stripePaymentIntentId: t.stripePaymentIntentId,
			stripeInvoiceId: t.stripeInvoiceId,
			stripeRefundId: t.stripeRefundId,
			refundability: refundedByTransactionId
				? computeAdminRefundability({
						transaction: t,
						refundedAmount: refundedByTransactionId.get(t.id) ?? new Decimal(0),
					})
				: null,
		})),
		total,
		limit,
		offset,
	});
});

admin.openapi(getOrganizationProjects, async (c) => {
	const { orgId } = c.req.valid("param");

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const projects = await db
		.select({
			id: tables.project.id,
			name: tables.project.name,
			mode: tables.project.mode,
			status: tables.project.status,
			cachingEnabled: tables.project.cachingEnabled,
			createdAt: tables.project.createdAt,
		})
		.from(tables.project)
		.where(eq(tables.project.organizationId, orgId))
		.orderBy(desc(tables.project.createdAt));

	return c.json({
		projects: projects.map((p) => ({
			...p,
			createdAt: p.createdAt.toISOString(),
		})),
		total: projects.length,
	});
});

admin.openapi(getOrganizationApiKeys, async (c) => {
	const { orgId } = c.req.valid("param");
	const query = c.req.valid("query");
	const limit = query.limit ?? 25;
	const offset = query.offset ?? 0;
	const status = query.status ?? "active";

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const projectIds = await db
		.select({ id: tables.project.id })
		.from(tables.project)
		.where(eq(tables.project.organizationId, orgId));

	const ids = projectIds.map((p) => p.id);

	if (ids.length === 0) {
		return c.json({
			apiKeys: [],
			total: 0,
			limit,
			offset,
			counts: emptyKeyStatusCounts(),
		});
	}

	const apiKeyStatusExpr = sql<string>`COALESCE(${tables.apiKey.status}, 'active')`;
	const countRows = await db
		.select({
			status: apiKeyStatusExpr,
			count: sql<number>`COUNT(*)`,
		})
		.from(tables.apiKey)
		.where(inArray(tables.apiKey.projectId, ids))
		.groupBy(apiKeyStatusExpr);

	const counts = toKeyStatusCounts(countRows);
	const total = status === "all" ? counts.all : counts[status];

	const apiKeys = await db
		.select({
			id: tables.apiKey.id,
			tokenMasked: tables.apiKey.tokenMasked,
			description: tables.apiKey.description,
			status: tables.apiKey.status,
			usage: tables.apiKey.usage,
			usageLimit: tables.apiKey.usageLimit,
			projectId: tables.apiKey.projectId,
			projectName: tables.project.name,
			createdAt: tables.apiKey.createdAt,
		})
		.from(tables.apiKey)
		.innerJoin(tables.project, eq(tables.apiKey.projectId, tables.project.id))
		.where(
			and(
				inArray(tables.apiKey.projectId, ids),
				keyStatusCondition(tables.apiKey.status, status),
			),
		)
		.orderBy(desc(tables.apiKey.createdAt))
		.limit(limit)
		.offset(offset);

	const apiKeyIds = apiKeys.map((k) => k.id);
	const iamRules = apiKeyIds.length
		? await db
				.select()
				.from(tables.apiKeyIamRule)
				.where(inArray(tables.apiKeyIamRule.apiKeyId, apiKeyIds))
				.orderBy(desc(tables.apiKeyIamRule.createdAt))
		: [];

	const rulesByKey = new Map<string, typeof iamRules>();
	for (const rule of iamRules) {
		const list = rulesByKey.get(rule.apiKeyId) ?? [];
		list.push(rule);
		rulesByKey.set(rule.apiKeyId, list);
	}

	return c.json({
		apiKeys: apiKeys.map((k) => ({
			...k,
			token: k.tokenMasked,
			tokenMasked: undefined,
			usage: String(k.usage),
			usageLimit: k.usageLimit ? String(k.usageLimit) : null,
			createdAt: k.createdAt.toISOString(),
			iamRules: (rulesByKey.get(k.id) ?? []).map((r) => ({
				id: r.id,
				createdAt: r.createdAt.toISOString(),
				updatedAt: r.updatedAt.toISOString(),
				apiKeyId: r.apiKeyId,
				ruleType: r.ruleType,
				ruleValue: r.ruleValue,
				status: r.status,
			})),
		})),
		total,
		limit,
		offset,
		counts,
	});
});

admin.openapi(getOrganizationProviderKeys, async (c) => {
	const { orgId } = c.req.valid("param");
	const status = c.req.valid("query").status ?? "active";

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const providerKeyStatusExpr = sql<string>`COALESCE(${tables.providerKey.status}, 'active')`;
	const providerKeyCountRows = await db
		.select({
			status: providerKeyStatusExpr,
			count: sql<number>`COUNT(*)`,
		})
		.from(tables.providerKey)
		.where(eq(tables.providerKey.organizationId, orgId))
		.groupBy(providerKeyStatusExpr);

	const counts = toKeyStatusCounts(providerKeyCountRows);

	const providerKeys = await db
		.select({
			id: tables.providerKey.id,
			tokenMasked: tables.providerKey.tokenMasked,
			tokenHash: tables.providerKey.tokenHash,
			provider: tables.providerKey.provider,
			name: tables.providerKey.name,
			description: tables.providerKey.description,
			baseUrl: tables.providerKey.baseUrl,
			status: tables.providerKey.status,
			usageLimit: tables.providerKey.usageLimit,
			usage: tables.providerKey.usage,
			createdAt: tables.providerKey.createdAt,
			updatedAt: tables.providerKey.updatedAt,
		})
		.from(tables.providerKey)
		.where(
			and(
				eq(tables.providerKey.organizationId, orgId),
				keyStatusCondition(tables.providerKey.status, status),
			),
		)
		.orderBy(desc(tables.providerKey.createdAt));

	return c.json({
		// Explicit allowlist, never a spread of the row: a provider token is
		// write-only once stored, and an admin identifies a key by its mask and
		// its `tokenHash` (which matches `log.usedApiKeyHash`).
		providerKeys: providerKeys.map((k) => ({
			id: k.id,
			token: k.tokenMasked,
			tokenHash: k.tokenHash,
			provider: k.provider,
			name: k.name,
			description: k.description,
			baseUrl: k.baseUrl,
			status: k.status,
			usageLimit: k.usageLimit,
			usage: k.usage,
			createdAt: k.createdAt.toISOString(),
			updatedAt: k.updatedAt.toISOString(),
		})),
		total: providerKeys.length,
		counts,
	});
});

admin.openapi(getOrganizationMembers, async (c) => {
	const { orgId } = c.req.valid("param");

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const [members, teams] = await Promise.all([
		db.query.userOrganization.findMany({
			where: { organizationId: { eq: orgId } },
			with: {
				user: {
					columns: {
						id: true,
						email: true,
						name: true,
						emailVerified: true,
						status: true,
						organizationLimit: true,
						...accountRiskColumns,
					},
				},
				team: { columns: { id: true, name: true, isDefault: true } },
				iamRules: true,
			},
			orderBy: { createdAt: "desc" },
		}),
		db.query.organizationTeam.findMany({
			where: { organizationId: { eq: orgId } },
			with: {
				members: {
					columns: { id: true, userId: true },
					with: {
						user: { columns: { name: true, email: true } },
					},
				},
				projects: {
					with: {
						project: {
							columns: { id: true, name: true, status: true },
						},
					},
				},
				iamRules: true,
			},
			orderBy: { name: "asc" },
		}),
	]);
	const organizationCounts = await countUserOrganizations(
		db,
		members.map((member) => member.userId),
	);

	return c.json({
		members: members.map((m) => ({
			id: m.id,
			userId: m.userId,
			role: m.role,
			createdAt: m.createdAt.toISOString(),
			roleAssignmentSource: m.roleAssignmentSource,
			teamAssignmentSource: m.teamAssignmentSource,
			team: m.team,
			iamRules: m.iamRules.map((rule) => ({
				id: rule.id,
				createdAt: rule.createdAt.toISOString(),
				updatedAt: rule.updatedAt.toISOString(),
				ruleType: rule.ruleType,
				ruleValue: rule.ruleValue,
				status: rule.status,
			})),
			user: {
				id: m.user!.id,
				email: m.user!.email,
				name: m.user!.name,
				emailVerified: m.user!.emailVerified,
				status: m.user!.status,
				risk: toAccountRisk(m.user!),
				organizations: {
					count: organizationCounts.get(m.userId) ?? 0,
					limit: resolveUserOrganizationLimit(m.user!.organizationLimit),
					limitOverride: m.user!.organizationLimit,
				},
			},
		})),
		total: members.length,
		teams: teams.map((team) => ({
			id: team.id,
			name: team.name,
			isDefault: team.isDefault,
			createdAt: team.createdAt.toISOString(),
			updatedAt: team.updatedAt.toISOString(),
			budget: {
				maxApiKeys: team.maxApiKeys,
				usageLimit: team.usageLimit,
				periodUsageLimit: team.periodUsageLimit,
				periodUsageDurationValue: team.periodUsageDurationValue,
				periodUsageDurationUnit: team.periodUsageDurationUnit,
			},
			members: team.members.map((member) => ({
				id: member.id,
				userId: member.userId,
				name: member.user?.name ?? null,
				email: member.user!.email,
			})),
			projects: team.projects
				.filter((entry) => entry.project && entry.project.status !== "deleted")
				.map((entry) => ({
					id: entry.project!.id,
					name: entry.project!.name,
				})),
			iamRules: team.iamRules.map((rule) => ({
				id: rule.id,
				createdAt: rule.createdAt.toISOString(),
				updatedAt: rule.updatedAt.toISOString(),
				ruleType: rule.ruleType,
				ruleValue: rule.ruleValue,
				status: rule.status,
			})),
		})),
		teamTotal: teams.length,
	});
});

// ==================== Project-Level Endpoints ====================

const projectMetricsSchema = z.object({
	project: projectSchema,
	window: tokenWindowSchema,
	startDate: z.string(),
	endDate: z.string(),
	totalRequests: z.number(),
	totalTokens: z.number(),
	totalCost: z.number(),
	creditsRequestCount: z.number(),
	apiKeysRequestCount: z.number(),
	creditsCost: z.number(),
	apiKeysCost: z.number(),
	inputTokens: z.number(),
	inputCost: z.number(),
	outputTokens: z.number(),
	outputCost: z.number(),
	cachedTokens: z.number(),
	cachedCost: z.number(),
	cacheWriteTokens: z.number(),
	cacheWriteCost: z.number(),
	dataStorageCost: z.number(),
	mostUsedModel: z.string().nullable(),
	mostUsedProvider: z.string().nullable(),
	mostUsedModelCost: z.number(),
	discountSavings: z.number(),
});

const getProjectMetrics = createRoute({
	method: "get",
	path: "/organizations/{orgId}/projects/{projectId}/metrics",
	request: {
		params: z.object({
			orgId: z.string(),
			projectId: z.string(),
		}),
		query: z.object({
			window: tokenWindowSchema.default("1d").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: projectMetricsSchema.openapi({}),
				},
			},
			description: "Project metrics.",
		},
		404: {
			description: "Project not found.",
		},
	},
});

admin.openapi(getProjectMetrics, async (c) => {
	const { orgId, projectId } = c.req.valid("param");
	const query = c.req.valid("query");
	const windowParam = query.window ?? "1d";

	// Fetch project and verify it belongs to the organization
	const project = await db.query.project.findFirst({
		where: {
			id: { eq: projectId },
			organizationId: { eq: orgId },
		},
	});

	if (!project) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const now = new Date();
	const windowHours: Record<string, number> = {
		"1h": 1,
		"4h": 4,
		"12h": 12,
		"1d": 24,
		"7d": 7 * 24,
		"30d": 30 * 24,
		"90d": 90 * 24,
		"365d": 365 * 24,
	};
	const hours = windowHours[windowParam] ?? 24;
	// eslint-disable-next-line no-mixed-operators
	const startDate = new Date(now.getTime() - hours * 60 * 60 * 1000);

	let totalRequests = 0;
	let totalTokens = 0;
	let totalCost = 0;
	let creditsRequestCount = 0;
	let apiKeysRequestCount = 0;
	let creditsCost = 0;
	let apiKeysCost = 0;
	let inputTokens = 0;
	let inputCost = 0;
	let outputTokens = 0;
	let outputCost = 0;
	let cachedTokens = 0;
	let cachedCost = 0;
	let cacheWriteTokens = 0;
	let cacheWriteCost = 0;
	let dataStorageCost = 0;
	let discountSavings = 0;
	let mostUsedModel: string | null = null;
	let mostUsedProvider: string | null = null;
	let mostUsedModelCost = 0;

	const totalsQuery = db
		.select({
			totalRequests:
				sql<number>`COALESCE(SUM(${projectHourlyStats.requestCount}), 0)`.as(
					"totalRequests",
				),
			...modeSplitFields(projectHourlyStats),
			inputTokens:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.inputTokens} AS NUMERIC)), 0)`.as(
					"inputTokens",
				),
			outputTokens:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.outputTokens} AS NUMERIC)), 0)`.as(
					"outputTokens",
				),
			cachedTokens:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.cachedTokens} AS NUMERIC)), 0)`.as(
					"cachedTokens",
				),
			cacheWriteTokens:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.cacheWriteTokens} AS NUMERIC)), 0)`.as(
					"cacheWriteTokens",
				),
			totalTokens:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.totalTokens} AS NUMERIC)), 0)`.as(
					"totalTokens",
				),
			totalCost:
				sql<number>`COALESCE(SUM(cast(${projectHourlyStats.cost} as double precision)), 0)`.as(
					"totalCost",
				),
			inputCost:
				sql<number>`COALESCE(SUM(cast(${projectHourlyStats.inputCost} as double precision)), 0)`.as(
					"inputCost",
				),
			outputCost:
				sql<number>`COALESCE(SUM(cast(${projectHourlyStats.outputCost} as double precision)), 0)`.as(
					"outputCost",
				),
			discountSavings:
				sql<number>`COALESCE(SUM(cast(${projectHourlyStats.discountSavings} as double precision)), 0)`.as(
					"discountSavings",
				),
			cachedInputCost:
				sql<number>`COALESCE(SUM(cast(${projectHourlyStats.cachedInputCost} as double precision)), 0)`.as(
					"cachedInputCost",
				),
			cacheWriteInputCost:
				sql<number>`COALESCE(SUM(cast(${projectHourlyStats.cacheWriteInputCost} as double precision)), 0)`.as(
					"cacheWriteInputCost",
				),
			dataStorageCost:
				sql<number>`COALESCE(SUM(cast(${projectHourlyStats.dataStorageCost} as double precision)), 0)`.as(
					"dataStorageCost",
				),
		})
		.from(projectHourlyStats)
		.where(
			and(
				eq(projectHourlyStats.projectId, projectId),
				gte(projectHourlyStats.hourTimestamp, startDate),
				lt(projectHourlyStats.hourTimestamp, now),
			),
		);

	// Query model stats for most used model (by cost)
	const modelRowsQuery = db
		.select({
			usedModel: projectHourlyModelStats.usedModel,
			usedProvider: projectHourlyModelStats.usedProvider,
			totalCost:
				sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`.as(
					"totalCost",
				),
		})
		.from(projectHourlyModelStats)
		.where(
			and(
				eq(projectHourlyModelStats.projectId, projectId),
				gte(projectHourlyModelStats.hourTimestamp, startDate),
				lt(projectHourlyModelStats.hourTimestamp, now),
			),
		)
		.groupBy(
			projectHourlyModelStats.usedModel,
			projectHourlyModelStats.usedProvider,
		);

	const [[totals], modelRows] = await Promise.all([
		totalsQuery,
		modelRowsQuery,
	]);

	if (totals) {
		totalRequests = Number(totals.totalRequests) || 0;
		totalTokens = Number(totals.totalTokens) || 0;
		totalCost = Number(totals.totalCost) || 0;
		creditsRequestCount = Number(totals.creditsRequestCount) || 0;
		apiKeysRequestCount = Number(totals.apiKeysRequestCount) || 0;
		creditsCost = Number(totals.creditsCost) || 0;
		apiKeysCost = Number(totals.apiKeysCost) || 0;
		inputTokens = Number(totals.inputTokens) || 0;
		inputCost = Number(totals.inputCost) || 0;
		outputTokens = Number(totals.outputTokens) || 0;
		outputCost = Number(totals.outputCost) || 0;
		cachedTokens = Number(totals.cachedTokens) || 0;
		cachedCost = Number(totals.cachedInputCost) || 0;
		cacheWriteTokens = Number(totals.cacheWriteTokens) || 0;
		cacheWriteCost = Number(totals.cacheWriteInputCost) || 0;
		dataStorageCost = Number(totals.dataStorageCost) || 0;
		discountSavings = Number(totals.discountSavings) || 0;
	}

	const top = topMappingByCost(modelRows);
	if (top) {
		mostUsedModel = top.model;
		mostUsedProvider = top.provider;
		mostUsedModelCost = top.cost;
	}

	return c.json({
		project: {
			id: project.id,
			name: project.name,
			mode: project.mode,
			status: project.status,
			cachingEnabled: project.cachingEnabled,
			createdAt: project.createdAt.toISOString(),
		},
		window: windowParam,
		startDate: startDate.toISOString(),
		endDate: now.toISOString(),
		totalRequests,
		totalTokens,
		totalCost,
		creditsRequestCount,
		apiKeysRequestCount,
		creditsCost,
		apiKeysCost,
		inputTokens,
		inputCost,
		outputTokens,
		outputCost,
		cachedTokens,
		cachedCost,
		cacheWriteTokens,
		cacheWriteCost,
		dataStorageCost,
		mostUsedModel,
		mostUsedProvider,
		mostUsedModelCost,
		discountSavings,
	});
});

const logEntrySchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	duration: z.number(),
	requestedModel: z.string().nullable(),
	usedModel: z.string(),
	usedProvider: z.string(),
	usedModelMapping: z.string().nullable(),
	requestId: z.string().nullable(),
	traceId: z.string().nullable(),
	sessionId: z.string().nullable(),
	projectId: z.string(),
	projectName: z.string().nullable(),
	organizationId: z.string(),
	apiKeyId: z.string(),
	apiKeyName: z.string().nullable(),
	apiKeyUserId: z.string().nullable(),
	apiKeyUserEmail: z.string().nullable(),
	promptTokens: z.string().nullable(),
	completionTokens: z.string().nullable(),
	totalTokens: z.string().nullable(),
	reasoningTokens: z.string().nullable(),
	cachedTokens: z.string().nullable(),
	cacheWriteTokens: z.string().nullable(),
	imageInputTokens: z.string().nullable(),
	imageOutputTokens: z.string().nullable(),
	cost: z.number().nullable(),
	inputCost: z.number().nullable(),
	outputCost: z.number().nullable(),
	cachedInputCost: z.number().nullable(),
	cacheWriteInputCost: z.number().nullable(),
	requestCost: z.number().nullable(),
	webSearchCost: z.number().nullable(),
	webSearchEngine: z.string().nullable(),
	webSearchType: z.enum(["native", "gateway"]).nullable(),
	contentFilterCost: z.number().nullable(),
	imageInputCost: z.number().nullable(),
	imageOutputCost: z.number().nullable(),
	videoOutputCost: z.number().nullable(),
	dataStorageCost: z.number().nullable(),
	hasError: z.boolean().nullable(),
	errorDetails: z.any().nullable(),
	internalErrorDetails: z.any().nullable(),
	finishReason: z.string().nullable(),
	unifiedFinishReason: z.string().nullable(),
	cached: z.boolean().nullable(),
	streamed: z.boolean().nullable(),
	canceled: z.boolean().nullable(),
	retried: z.boolean().nullable(),
	retriedByLogId: z.string().nullable(),
	apiOrigin: z.string().nullable(),
	source: z.string().nullable(),
	content: z.string().nullable(),
	reasoningContent: z.string().nullable(),
	mode: z.string(),
	usedMode: z.string(),
	discount: z.number().nullable(),
	pricingTier: z.string().nullable(),
	pricingPeriod: z.string().nullable(),
	timeToFirstToken: z.number().nullable(),
	timeToFirstReasoningToken: z.number().nullable(),
	responseSize: z.number().nullable(),
	temperature: z.number().nullable(),
	maxTokens: z.number().nullable(),
	topP: z.number().nullable(),
	frequencyPenalty: z.number().nullable(),
	reasoningEffort: z.string().nullable(),
	reasoningMaxTokens: z.number().nullable(),
	effort: z.string().nullable(),
	responseFormat: z.any().nullable(),
	tools: z.any().nullable(),
	toolChoice: z.any().nullable(),
	toolResults: z.any().nullable(),
	messages: z.any().nullable(),
	params: z.any().nullable(),
	plugins: z.array(z.string()).nullable(),
	pluginResults: z.any().nullable(),
	customHeaders: z.any().nullable(),
	routingMetadata: z.any().nullable(),
});

const projectLogsSchema = z.object({
	logs: z.array(logEntrySchema),
	pagination: z.object({
		nextCursor: z.string().nullable(),
		hasMore: z.boolean(),
		limit: z.number(),
	}),
});

interface AdminLogQuery {
	limit?: number;
	cursor?: string;
	provider?: string;
	model?: string;
	source?: string;
	unifiedFinishReason?: string;
	hasError?: string;
	errorType?: (typeof LOG_ERROR_TYPES)[number];
	userEmail?: string;
	projectId?: string;
}

const adminLogQuerySchema = z.object({
	limit: z.coerce.number().min(1).max(100).default(50).optional(),
	cursor: z.string().optional(),
	provider: z.string().optional(),
	model: z.string().optional(),
	source: z.string().optional(),
	unifiedFinishReason: z.string().optional(),
	hasError: z.string().optional(),
	errorType: z.enum(LOG_ERROR_TYPES).optional(),
	// Seat filter: matches logs whose API key was created by the user with this
	// email (case-insensitive). Scanning `log` is acceptable here because the
	// query is always narrowed to one organization or project.
	userEmail: z.string().optional(),
});

/**
 * Shared reader for the admin log views. `scope` narrows to one project or one
 * organization; every filter below applies identically to both.
 */
async function fetchAdminLogs(scope: SQLWrapper, query: AdminLogQuery) {
	const limit = query.limit ?? 50;
	const whereConditions: SQLWrapper[] = [scope];

	if (query.projectId) {
		const projectIds = query.projectId.split(",").filter(Boolean);
		if (projectIds.length === 1) {
			whereConditions.push(eq(tables.log.projectId, projectIds[0]));
		} else if (projectIds.length > 1) {
			whereConditions.push(inArray(tables.log.projectId, projectIds));
		}
	}

	if (query.provider) {
		const providerValues = query.provider.split(",").filter(Boolean);
		if (providerValues.length === 1) {
			whereConditions.push(eq(tables.log.usedProvider, providerValues[0]));
		} else if (providerValues.length > 1) {
			whereConditions.push(inArray(tables.log.usedProvider, providerValues));
		}
	}

	if (query.model) {
		whereConditions.push(eq(rootModelIdSql(tables.log.usedModel), query.model));
	}

	if (query.source) {
		whereConditions.push(eq(tables.log.source, query.source));
	}

	if (query.unifiedFinishReason) {
		whereConditions.push(
			eq(tables.log.unifiedFinishReason, query.unifiedFinishReason),
		);
	}

	const userEmail = query.userEmail?.trim();
	if (userEmail) {
		whereConditions.push(
			inArray(
				tables.log.apiKeyId,
				db
					.select({ id: tables.apiKey.id })
					.from(tables.apiKey)
					.innerJoin(tables.user, eq(tables.user.id, tables.apiKey.createdBy))
					.where(sql`lower(${tables.user.email}) = ${userEmail.toLowerCase()}`),
			),
		);
	}

	// `hasError=true` is the legacy shape of `errorType=any`
	const errorFilter = buildLogErrorFilter(
		query.errorType ?? (query.hasError === "true" ? "any" : undefined),
	);
	if (errorFilter) {
		whereConditions.push(errorFilter);
	}

	if (query.cursor) {
		const cursorLog = await db
			.select({ createdAt: tables.log.createdAt })
			.from(tables.log)
			.where(eq(tables.log.id, query.cursor))
			.limit(1);

		if (cursorLog.length === 0) {
			throw new HTTPException(400, {
				message: "Invalid or stale cursor",
			});
		}

		const cursorCreatedAt = cursorLog[0].createdAt;
		whereConditions.push(
			or(
				lt(tables.log.createdAt, cursorCreatedAt),
				and(
					eq(tables.log.createdAt, cursorCreatedAt),
					lt(tables.log.id, query.cursor),
				),
			)!,
		);
	}

	const logRows = await db
		.select({
			id: tables.log.id,
			createdAt: tables.log.createdAt,
			duration: tables.log.duration,
			requestedModel: tables.log.requestedModel,
			usedModel: tables.log.usedModel,
			usedProvider: tables.log.usedProvider,
			usedModelMapping: tables.log.usedModelMapping,
			requestId: tables.log.requestId,
			traceId: tables.log.traceId,
			sessionId: tables.log.sessionId,
			projectId: tables.log.projectId,
			projectName: tables.project.name,
			organizationId: tables.log.organizationId,
			apiKeyId: tables.log.apiKeyId,
			apiKeyName: tables.apiKey.description,
			apiKeyUserId: tables.user.id,
			apiKeyUserEmail: tables.user.email,
			promptTokens: tables.log.promptTokens,
			completionTokens: tables.log.completionTokens,
			totalTokens: tables.log.totalTokens,
			reasoningTokens: tables.log.reasoningTokens,
			cachedTokens: tables.log.cachedTokens,
			cacheWriteTokens: tables.log.cacheWriteTokens,
			imageInputTokens: tables.log.imageInputTokens,
			imageOutputTokens: tables.log.imageOutputTokens,
			cost: tables.log.cost,
			inputCost: tables.log.inputCost,
			outputCost: tables.log.outputCost,
			cachedInputCost: tables.log.cachedInputCost,
			cacheWriteInputCost: tables.log.cacheWriteInputCost,
			requestCost: tables.log.requestCost,
			webSearchCost: tables.log.webSearchCost,
			webSearchEngine: tables.log.webSearchEngine,
			webSearchType: tables.log.webSearchType,
			contentFilterCost: tables.log.contentFilterCost,
			imageInputCost: tables.log.imageInputCost,
			imageOutputCost: tables.log.imageOutputCost,
			videoOutputCost: tables.log.videoOutputCost,
			dataStorageCost: tables.log.dataStorageCost,
			hasError: tables.log.hasError,
			errorDetails: tables.log.errorDetails,
			internalErrorDetails: tables.log.internalErrorDetails,
			finishReason: tables.log.finishReason,
			unifiedFinishReason: tables.log.unifiedFinishReason,
			cached: tables.log.cached,
			streamed: tables.log.streamed,
			canceled: tables.log.canceled,
			retried: tables.log.retried,
			retriedByLogId: tables.log.retriedByLogId,
			apiOrigin: tables.log.apiOrigin,
			source: tables.log.source,
			content: tables.log.content,
			reasoningContent: tables.log.reasoningContent,
			mode: tables.log.mode,
			usedMode: tables.log.usedMode,
			discount: tables.log.discount,
			pricingTier: tables.log.pricingTier,
			pricingPeriod: tables.log.pricingPeriod,
			timeToFirstToken: tables.log.timeToFirstToken,
			timeToFirstReasoningToken: tables.log.timeToFirstReasoningToken,
			responseSize: tables.log.responseSize,
			temperature: tables.log.temperature,
			maxTokens: tables.log.maxTokens,
			topP: tables.log.topP,
			frequencyPenalty: tables.log.frequencyPenalty,
			reasoningEffort: tables.log.reasoningEffort,
			reasoningMaxTokens: tables.log.reasoningMaxTokens,
			effort: tables.log.effort,
			responseFormat: tables.log.responseFormat,
			tools: tables.log.tools,
			toolChoice: tables.log.toolChoice,
			toolResults: tables.log.toolResults,
			messages: tables.log.messages,
			params: tables.log.params,
			plugins: tables.log.plugins,
			pluginResults: tables.log.pluginResults,
			customHeaders: tables.log.customHeaders,
			routingMetadata: tables.log.routingMetadata,
		})
		.from(tables.log)
		.leftJoin(tables.project, eq(tables.project.id, tables.log.projectId))
		.leftJoin(tables.apiKey, eq(tables.apiKey.id, tables.log.apiKeyId))
		.leftJoin(tables.user, eq(tables.user.id, tables.apiKey.createdBy))
		.where(and(...whereConditions))
		.orderBy(desc(tables.log.createdAt), desc(tables.log.id))
		.limit(limit + 1);

	const hasMore = logRows.length > limit;
	const paginatedLogs = hasMore ? logRows.slice(0, limit) : logRows;
	const nextCursor =
		hasMore && paginatedLogs.length > 0
			? paginatedLogs[paginatedLogs.length - 1].id
			: null;

	return {
		logs: paginatedLogs.map((l) => ({
			...l,
			messages: scrubMessagesBase64(l.messages),
			content:
				l.content && l.content.includes(";base64,")
					? "[image_generated]"
					: l.content,
			promptTokens: l.promptTokens ? String(l.promptTokens) : null,
			completionTokens: l.completionTokens ? String(l.completionTokens) : null,
			totalTokens: l.totalTokens ? String(l.totalTokens) : null,
			reasoningTokens: l.reasoningTokens ? String(l.reasoningTokens) : null,
			cachedTokens: l.cachedTokens ? String(l.cachedTokens) : null,
			cacheWriteTokens: l.cacheWriteTokens ? String(l.cacheWriteTokens) : null,
			imageInputTokens: l.imageInputTokens ? String(l.imageInputTokens) : null,
			imageOutputTokens: l.imageOutputTokens
				? String(l.imageOutputTokens)
				: null,
			dataStorageCost: l.dataStorageCost ? Number(l.dataStorageCost) : null,
			createdAt: l.createdAt.toISOString(),
		})),
		pagination: {
			nextCursor,
			hasMore,
			limit,
		},
	};
}

const getProjectLogs = createRoute({
	method: "get",
	path: "/organizations/{orgId}/projects/{projectId}/logs",
	request: {
		params: z.object({
			orgId: z.string(),
			projectId: z.string(),
		}),
		query: adminLogQuerySchema,
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: projectLogsSchema.openapi({}),
				},
			},
			description: "Project logs.",
		},
		404: {
			description: "Project not found.",
		},
	},
});

admin.openapi(getProjectLogs, async (c) => {
	const { orgId, projectId } = c.req.valid("param");
	const query = c.req.valid("query");

	// Verify project belongs to the organization
	const project = await db.query.project.findFirst({
		where: {
			id: { eq: projectId },
			organizationId: { eq: orgId },
		},
	});

	if (!project) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	return c.json(
		await fetchAdminLogs(eq(tables.log.projectId, projectId), query),
	);
});

const getOrganizationLogs = createRoute({
	method: "get",
	path: "/organizations/{orgId}/logs",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		query: adminLogQuerySchema.extend({
			// Comma-separated project ids.
			projectId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: projectLogsSchema.openapi({}),
				},
			},
			description: "Organization logs.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

admin.openapi(getOrganizationLogs, async (c) => {
	const { orgId } = c.req.valid("param");
	const query = c.req.valid("query");

	const organization = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!organization) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	return c.json(
		await fetchAdminLogs(eq(tables.log.organizationId, orgId), query),
	);
});

// ==================== Discount Management ====================

// Get valid provider IDs as a Set for O(1) lookup
const validProviderIds = new Set<string>(providers.map((p) => p.id));

// Build a map of provider -> Set of valid canonical model IDs served by that provider.
// Only canonical model IDs are accepted as discount/rate-limit targets — the
// provider-specific externalId is reserved for upstream requests only.
const providerModelMappings = new Map<string, Set<string>>();
for (const model of models) {
	for (const mapping of model.providers) {
		if (!providerModelMappings.has(mapping.providerId)) {
			providerModelMappings.set(mapping.providerId, new Set<string>());
		}
		providerModelMappings.get(mapping.providerId)!.add(model.id);
	}
}

// All valid canonical model IDs.
const validModelIds = new Set<string>(models.map((m) => m.id));

const discountSchema = z.object({
	id: z.string(),
	organizationId: z.string().nullable(),
	provider: z.string().nullable(),
	model: z.string().nullable(),
	discountPercent: z.string(),
	excludedCostTypes: z.array(z.enum(DISCOUNT_EXCLUDABLE_COST_TYPES)),
	reason: z.string().nullable(),
	expiresAt: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

const discountsListSchema = z.object({
	discounts: z.array(discountSchema),
	total: z.number(),
});

const createDiscountBodySchema = z.object({
	provider: z.string().nullable().optional(),
	model: z.string().nullable().optional(),
	discountPercent: z.coerce
		.number()
		.min(0, "Discount must be at least 0%")
		.max(100, "Discount cannot exceed 100%"),
	// Cost types billed at full price. Omitted: none on create, unchanged on update.
	excludedCostTypes: z
		.array(z.enum(DISCOUNT_EXCLUDABLE_COST_TYPES))
		.transform((types) => [...new Set(types)])
		.optional(),
	reason: z.string().nullable().optional(),
	expiresAt: z.string().nullable().optional(),
});

// --- Global Discounts ---

const getGlobalDiscounts = createRoute({
	method: "get",
	path: "/discounts",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: discountsListSchema.openapi({}),
				},
			},
			description: "List of global discounts.",
		},
	},
});

const createGlobalDiscount = createRoute({
	method: "post",
	path: "/discounts",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createDiscountBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: discountSchema.openapi({}),
				},
			},
			description: "Created global discount.",
		},
		400: {
			description: "Invalid discount data.",
		},
		409: {
			description:
				"Discount already exists for this provider/model combination.",
		},
	},
});

const deleteGlobalDiscount = createRoute({
	method: "delete",
	path: "/discounts/{discountId}",
	request: {
		params: z.object({
			discountId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Discount deleted.",
		},
		404: {
			description: "Discount not found.",
		},
	},
});

const updateGlobalDiscount = createRoute({
	method: "put",
	path: "/discounts/{discountId}",
	request: {
		params: z.object({ discountId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: createDiscountBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: discountSchema.openapi({}) },
			},
			description: "Updated global discount.",
		},
		400: { description: "Invalid discount data." },
		404: { description: "Discount not found." },
		409: {
			description:
				"Discount already exists for this provider/model combination.",
		},
	},
});

const routingScoreMultiplierSchema = z.object({
	id: z.string(),
	provider: z.string().nullable(),
	model: z.string().nullable(),
	scoreMultiplier: z.string(),
	reason: z.string().nullable(),
	expiresAt: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

const routingScoreMultipliersListSchema = z.object({
	multipliers: z.array(routingScoreMultiplierSchema),
	total: z.number(),
});

const createRoutingScoreMultiplierBodySchema = z.object({
	provider: z.string().nullable().optional(),
	model: z.string().nullable().optional(),
	scoreMultiplier: z.coerce
		.number()
		.min(-100, "Score multiplier cannot reduce routing price below zero"),
	reason: z.string().nullable().optional(),
	expiresAt: z.string().nullable().optional(),
});

const getRoutingScoreMultipliers = createRoute({
	method: "get",
	path: "/routing-score-multipliers",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: routingScoreMultipliersListSchema.openapi({}),
				},
			},
			description: "List of internal routing score multipliers.",
		},
	},
});

const createRoutingScoreMultiplier = createRoute({
	method: "post",
	path: "/routing-score-multipliers",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createRoutingScoreMultiplierBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: routingScoreMultiplierSchema.openapi({}),
				},
			},
			description: "Created routing score multiplier.",
		},
		400: { description: "Invalid routing score multiplier." },
		409: {
			description: "Routing score multiplier already exists for this target.",
		},
	},
});

const deleteRoutingScoreMultiplier = createRoute({
	method: "delete",
	path: "/routing-score-multipliers/{multiplierId}",
	request: {
		params: z.object({ multiplierId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Routing score multiplier deleted.",
		},
		404: { description: "Routing score multiplier not found." },
	},
});

const updateRoutingScoreMultiplier = createRoute({
	method: "put",
	path: "/routing-score-multipliers/{multiplierId}",
	request: {
		params: z.object({ multiplierId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: createRoutingScoreMultiplierBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: routingScoreMultiplierSchema.openapi({}),
				},
			},
			description: "Updated routing score multiplier.",
		},
		400: { description: "Invalid routing score multiplier." },
		404: { description: "Routing score multiplier not found." },
		409: {
			description: "Routing score multiplier already exists for this target.",
		},
	},
});

// --- All Organization Discounts (across all organizations) ---

const orgDiscountSchema = discountSchema.extend({
	organizationName: z.string().nullable(),
});

const orgDiscountsListSchema = z.object({
	discounts: z.array(orgDiscountSchema),
	total: z.number(),
});

const getAllOrganizationDiscounts = createRoute({
	method: "get",
	path: "/discounts/organizations",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: orgDiscountsListSchema.openapi({}),
				},
			},
			description: "List of all organization-specific discounts.",
		},
	},
});

// --- Organization Discounts ---

const getOrganizationDiscounts = createRoute({
	method: "get",
	path: "/organizations/{orgId}/discounts",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: discountsListSchema.openapi({}),
				},
			},
			description: "List of organization discounts.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

const createOrganizationDiscount = createRoute({
	method: "post",
	path: "/organizations/{orgId}/discounts",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createDiscountBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: discountSchema.openapi({}),
				},
			},
			description: "Created organization discount.",
		},
		400: {
			description: "Invalid discount data.",
		},
		404: {
			description: "Organization not found.",
		},
		409: {
			description:
				"Discount already exists for this provider/model combination.",
		},
	},
});

const deleteOrganizationDiscount = createRoute({
	method: "delete",
	path: "/organizations/{orgId}/discounts/{discountId}",
	request: {
		params: z.object({
			orgId: z.string(),
			discountId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Discount deleted.",
		},
		404: {
			description: "Discount not found.",
		},
	},
});

const updateOrganizationDiscount = createRoute({
	method: "put",
	path: "/organizations/{orgId}/discounts/{discountId}",
	request: {
		params: z.object({
			orgId: z.string(),
			discountId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createDiscountBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: discountSchema.openapi({}) },
			},
			description: "Updated organization discount.",
		},
		400: { description: "Invalid discount data." },
		404: { description: "Discount not found." },
		409: {
			description:
				"Discount already exists for this provider/model combination.",
		},
	},
});

// --- Available Providers/Models for discount selection ---

const getAvailableProvidersAndModels = createRoute({
	method: "get",
	path: "/discounts/options",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							providers: z.array(
								z.object({
									id: z.string(),
									name: z.string(),
									source: z.enum(["catalogue", "airside"]),
								}),
							),
							mappings: z.array(
								z.object({
									providerId: z.string(),
									providerName: z.string(),
									modelId: z.string(),
									modelName: z.string(),
									family: z.string(),
									source: z.enum(["catalogue", "airside"]),
								}),
							),
						})
						.openapi({}),
				},
			},
			description:
				"Available providers and provider/model mappings for discount selection.",
		},
	},
});

// Helper to format discount for response
function formatDiscount(d: {
	id: string;
	organizationId: string | null;
	provider: string | null;
	model: string | null;
	discountPercent: string | null;
	excludedCostTypes: DiscountExcludableCostType[];
	reason: string | null;
	expiresAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}) {
	return {
		id: d.id,
		organizationId: d.organizationId,
		provider: d.provider,
		model: d.model,
		discountPercent: String(d.discountPercent),
		excludedCostTypes: d.excludedCostTypes,
		reason: d.reason,
		expiresAt: d.expiresAt?.toISOString() ?? null,
		createdAt: d.createdAt.toISOString(),
		updatedAt: d.updatedAt.toISOString(),
	};
}

function formatRoutingScoreMultiplier(multiplier: {
	id: string;
	provider: string | null;
	model: string | null;
	scoreMultiplier: string;
	reason: string | null;
	expiresAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}) {
	return {
		...multiplier,
		expiresAt: multiplier.expiresAt?.toISOString() ?? null,
		createdAt: multiplier.createdAt.toISOString(),
		updatedAt: multiplier.updatedAt.toISOString(),
	};
}

type CatalogueSource = "catalogue" | "airside";

interface ProviderModelOption {
	providerId: string;
	providerName: string;
	modelId: string;
	modelName: string;
	family: string;
	source: CatalogueSource;
}

/** Active Airside-owned mappings, which exist only in the DB. */
async function listAirsideMappings() {
	return await db
		.select({
			providerId: tables.modelProviderMapping.providerId,
			providerName: tables.provider.name,
			modelId: tables.model.id,
			modelName: tables.model.name,
			family: tables.model.family,
		})
		.from(tables.modelProviderMapping)
		.innerJoin(
			tables.model,
			eq(tables.model.id, tables.modelProviderMapping.modelId),
		)
		.leftJoin(
			tables.provider,
			eq(tables.provider.id, tables.modelProviderMapping.providerId),
		)
		.where(
			and(
				eq(tables.modelProviderMapping.source, "airside"),
				eq(tables.modelProviderMapping.status, "active"),
				isNull(tables.modelProviderMapping.region),
			),
		);
}

/** Active Airside carriers; catalogue entries take precedence by provider id. */
async function listAirsideCarriers() {
	return await db
		.select({
			id: tables.providerClaim.providerId,
			name: tables.providerClaim.customName,
		})
		.from(tables.providerClaim)
		.where(eq(tables.providerClaim.status, "active"));
}

/**
 * Providers and provider/model pairs an admin can target with a discount or a
 * rate limit: the static catalogue plus Airside listings. Custom carriers are
 * listed even without an approved model so a provider-wide cap is still
 * settable, and an Airside listing that supersedes a catalogue mapping is
 * reported once, under its Airside source.
 */
async function getProviderModelOptions(): Promise<{
	providers: { id: string; name: string; source: CatalogueSource }[];
	mappings: ProviderModelOption[];
}> {
	// modelId is the canonical model id — the provider-specific upstream
	// externalId is never exposed here or stored as a discount/rate-limit
	// target. modelName is the canonical model's human-readable display name.
	const mappings = new Map<string, ProviderModelOption>();

	for (const model of models) {
		for (const mapping of model.providers) {
			const provider = providers.find((p) => p.id === mapping.providerId);
			if (provider) {
				mappings.set(`${mapping.providerId}:${model.id}`, {
					providerId: mapping.providerId,
					providerName: provider.name,
					modelId: model.id,
					modelName: (model as { name?: string }).name ?? model.id,
					family: model.family,
					source: "catalogue",
				});
			}
		}
	}

	const [airsideMappings, customProviders] = await Promise.all([
		listAirsideMappings(),
		listAirsideCarriers(),
	]);

	const providerOptions = new Map<
		string,
		{ id: string; name: string; source: CatalogueSource }
	>(
		providers.map((p) => [
			p.id,
			{ id: p.id, name: p.name, source: "catalogue" as const },
		]),
	);

	for (const carrier of customProviders) {
		if (!providerOptions.has(carrier.id)) {
			providerOptions.set(carrier.id, {
				id: carrier.id,
				name: carrier.name ?? carrier.id,
				source: "airside",
			});
		}
	}

	for (const row of airsideMappings) {
		const providerOption = providerOptions.get(row.providerId);
		if (!providerOption) {
			providerOptions.set(row.providerId, {
				id: row.providerId,
				name: row.providerName ?? row.providerId,
				source: "airside",
			});
		}
		mappings.set(`${row.providerId}:${row.modelId}`, {
			providerId: row.providerId,
			providerName: providerOption?.name ?? row.providerName ?? row.providerId,
			modelId: row.modelId,
			modelName: row.modelName,
			family: row.family,
			source: "airside",
		});
	}

	return {
		providers: Array.from(providerOptions.values()),
		mappings: Array.from(mappings.values()),
	};
}

/** Whether a non-catalogue provider id belongs to an Airside carrier. */
async function isAirsideProviderId(providerId: string): Promise<boolean> {
	const [claim] = await db
		.select({ id: tables.providerClaim.id })
		.from(tables.providerClaim)
		.where(
			and(
				eq(tables.providerClaim.providerId, providerId),
				eq(tables.providerClaim.status, "active"),
			),
		)
		.limit(1);
	if (claim) {
		return true;
	}
	return await hasAirsideMapping(providerId, null);
}

/** Whether an active Airside listing exists for the model (on the provider). */
async function hasAirsideMapping(
	providerId: string | null,
	modelId: string | null,
): Promise<boolean> {
	const [row] = await db
		.select({ id: tables.modelProviderMapping.id })
		.from(tables.modelProviderMapping)
		.where(
			and(
				eq(tables.modelProviderMapping.source, "airside"),
				eq(tables.modelProviderMapping.status, "active"),
				...(providerId
					? [eq(tables.modelProviderMapping.providerId, providerId)]
					: []),
				...(modelId ? [eq(tables.modelProviderMapping.modelId, modelId)] : []),
			),
		)
		.limit(1);
	return Boolean(row);
}

// Helper to validate provider/model. Targets may come from the static
// catalogue or from an Airside listing, which lives only in the DB.
async function validateProviderAndModel(
	provider: string | null | undefined,
	model: string | null | undefined,
): Promise<{ error?: string }> {
	// Must have at least one of provider or model
	if (!provider && !model) {
		return { error: "At least one of provider or model must be specified" };
	}

	// Validate provider if specified
	if (
		provider &&
		!validProviderIds.has(provider) &&
		!(await isAirsideProviderId(provider))
	) {
		return { error: `Invalid provider: ${provider}` };
	}

	// Validate model if specified
	if (model) {
		// If provider is specified, check that the model is valid for that provider
		if (provider) {
			const providerModels = providerModelMappings.get(provider);
			if (
				(!providerModels || !providerModels.has(model)) &&
				!(await hasAirsideMapping(provider, model))
			) {
				return {
					error: `Invalid model "${model}" for provider "${provider}"`,
				};
			}
		} else {
			// No provider specified, just check model is valid globally
			if (
				!validModelIds.has(model) &&
				!(await hasAirsideMapping(null, model))
			) {
				return { error: `Invalid model: ${model}` };
			}
		}
	}

	return {};
}

// --- Global Discount Handlers ---

admin.openapi(getGlobalDiscounts, async (c) => {
	const discounts = await db
		.select()
		.from(tables.discount)
		.where(isNull(tables.discount.organizationId))
		.orderBy(desc(tables.discount.createdAt));

	return c.json({
		discounts: discounts.map(formatDiscount),
		total: discounts.length,
	});
});

admin.openapi(createGlobalDiscount, async (c) => {
	const body = c.req.valid("json");
	const provider = body.provider ?? null;
	const model = body.model ?? null;

	// Validate provider/model
	const validation = await validateProviderAndModel(provider, model);
	if (validation.error) {
		throw new HTTPException(400, { message: validation.error });
	}

	// Convert percentage to decimal (e.g., 30 -> 0.3)
	const discountDecimal = (body.discountPercent / 100).toFixed(4);

	// Check for existing discount
	const existing = await db
		.select({ id: tables.discount.id })
		.from(tables.discount)
		.where(
			and(
				isNull(tables.discount.organizationId),
				provider
					? eq(tables.discount.provider, provider)
					: isNull(tables.discount.provider),
				model
					? eq(tables.discount.model, model)
					: isNull(tables.discount.model),
			),
		)
		.limit(1);

	if (existing.length > 0) {
		throw new HTTPException(409, {
			message: "A discount already exists for this provider/model combination",
		});
	}

	const [created] = await cdb
		.insert(tables.discount)
		.values({
			organizationId: null,
			provider,
			model,
			discountPercent: discountDecimal,
			excludedCostTypes: body.excludedCostTypes ?? [],
			reason: body.reason ?? null,
			expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
		})
		.returning();

	return c.json(formatDiscount(created), 201);
});

admin.openapi(deleteGlobalDiscount, async (c) => {
	const { discountId } = c.req.valid("param");

	const [deleted] = await cdb
		.delete(tables.discount)
		.where(
			and(
				eq(tables.discount.id, discountId),
				isNull(tables.discount.organizationId),
			),
		)
		.returning({ id: tables.discount.id });

	if (!deleted) {
		throw new HTTPException(404, { message: "Discount not found" });
	}

	return c.json({ success: true });
});

function isUniqueViolation(error: unknown, constraint: string): boolean {
	const cause = error instanceof Error && error.cause ? error.cause : error;
	return (
		typeof cause === "object" &&
		cause !== null &&
		"code" in cause &&
		cause.code === "23505" &&
		"constraint" in cause &&
		cause.constraint === constraint
	);
}

const DUPLICATE_DISCOUNT_MESSAGE =
	"A discount already exists for this provider/model combination";
const DUPLICATE_ROUTING_SCORE_MULTIPLIER_MESSAGE =
	"A routing score multiplier already exists for this provider/model combination";

async function updateDiscount(
	discountId: string,
	organizationId: string | null,
	body: z.infer<typeof createDiscountBodySchema>,
) {
	const orgScope =
		organizationId === null
			? isNull(tables.discount.organizationId)
			: eq(tables.discount.organizationId, organizationId);
	const scope = and(eq(tables.discount.id, discountId), orgScope);

	const [before] = await db
		.select()
		.from(tables.discount)
		.where(scope)
		.limit(1);
	if (!before) {
		throw new HTTPException(404, { message: "Discount not found" });
	}

	const provider = body.provider ?? null;
	const model = body.model ?? null;
	const validation = await validateProviderAndModel(provider, model);
	if (validation.error) {
		throw new HTTPException(400, { message: validation.error });
	}

	// The unique constraint treats NULL targets as distinct, so check explicitly.
	const [duplicate] = await db
		.select({ id: tables.discount.id })
		.from(tables.discount)
		.where(
			and(
				orgScope,
				ne(tables.discount.id, discountId),
				provider
					? eq(tables.discount.provider, provider)
					: isNull(tables.discount.provider),
				model
					? eq(tables.discount.model, model)
					: isNull(tables.discount.model),
			),
		)
		.limit(1);
	if (duplicate) {
		throw new HTTPException(409, { message: DUPLICATE_DISCOUNT_MESSAGE });
	}

	let updated: typeof before | undefined;
	try {
		[updated] = await cdb
			.update(tables.discount)
			.set({
				provider,
				model,
				discountPercent: new Decimal(body.discountPercent).div(100).toFixed(4),
				...(body.excludedCostTypes !== undefined && {
					excludedCostTypes: body.excludedCostTypes,
				}),
				reason: body.reason ?? null,
				expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
			})
			.where(scope)
			.returning();
	} catch (error) {
		if (isUniqueViolation(error, "discount_org_provider_model_unique")) {
			throw new HTTPException(409, { message: DUPLICATE_DISCOUNT_MESSAGE });
		}
		throw error;
	}
	if (!updated) {
		throw new HTTPException(404, { message: "Discount not found" });
	}

	return { before, updated };
}

admin.openapi(updateGlobalDiscount, async (c) => {
	const { discountId } = c.req.valid("param");
	const { updated } = await updateDiscount(
		discountId,
		null,
		c.req.valid("json"),
	);
	return c.json(formatDiscount(updated), 200);
});

admin.openapi(getRoutingScoreMultipliers, async (c) => {
	const multipliers = await db
		.select()
		.from(tables.routingScoreMultiplier)
		.orderBy(desc(tables.routingScoreMultiplier.createdAt));

	return c.json({
		multipliers: multipliers.map(formatRoutingScoreMultiplier),
		total: multipliers.length,
	});
});

admin.openapi(createRoutingScoreMultiplier, async (c) => {
	const body = c.req.valid("json");
	const provider = body.provider ?? null;
	const model = body.model ?? null;
	const validation = await validateProviderAndModel(provider, model);
	if (validation.error) {
		throw new HTTPException(400, { message: validation.error });
	}

	const existing = await db
		.select({ id: tables.routingScoreMultiplier.id })
		.from(tables.routingScoreMultiplier)
		.where(
			and(
				provider
					? eq(tables.routingScoreMultiplier.provider, provider)
					: isNull(tables.routingScoreMultiplier.provider),
				model
					? eq(tables.routingScoreMultiplier.model, model)
					: isNull(tables.routingScoreMultiplier.model),
			),
		)
		.limit(1);
	if (existing.length > 0) {
		throw new HTTPException(409, {
			message:
				"A routing score multiplier already exists for this provider/model combination",
		});
	}

	const [created] = await cdb
		.insert(tables.routingScoreMultiplier)
		.values({
			provider,
			model,
			scoreMultiplier: (body.scoreMultiplier / 100).toFixed(4),
			reason: body.reason ?? null,
			expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
		})
		.returning();

	return c.json(formatRoutingScoreMultiplier(created), 201);
});

admin.openapi(deleteRoutingScoreMultiplier, async (c) => {
	const { multiplierId } = c.req.valid("param");
	const [deleted] = await cdb
		.delete(tables.routingScoreMultiplier)
		.where(eq(tables.routingScoreMultiplier.id, multiplierId))
		.returning({ id: tables.routingScoreMultiplier.id });

	if (!deleted) {
		throw new HTTPException(404, {
			message: "Routing score multiplier not found",
		});
	}

	return c.json({ success: true });
});

admin.openapi(updateRoutingScoreMultiplier, async (c) => {
	const { multiplierId } = c.req.valid("param");
	const body = c.req.valid("json");
	const provider = body.provider ?? null;
	const model = body.model ?? null;

	const [existing] = await db
		.select({ id: tables.routingScoreMultiplier.id })
		.from(tables.routingScoreMultiplier)
		.where(eq(tables.routingScoreMultiplier.id, multiplierId))
		.limit(1);
	if (!existing) {
		throw new HTTPException(404, {
			message: "Routing score multiplier not found",
		});
	}

	const validation = await validateProviderAndModel(provider, model);
	if (validation.error) {
		throw new HTTPException(400, { message: validation.error });
	}

	const [duplicate] = await db
		.select({ id: tables.routingScoreMultiplier.id })
		.from(tables.routingScoreMultiplier)
		.where(
			and(
				ne(tables.routingScoreMultiplier.id, multiplierId),
				provider
					? eq(tables.routingScoreMultiplier.provider, provider)
					: isNull(tables.routingScoreMultiplier.provider),
				model
					? eq(tables.routingScoreMultiplier.model, model)
					: isNull(tables.routingScoreMultiplier.model),
			),
		)
		.limit(1);
	if (duplicate) {
		throw new HTTPException(409, {
			message: DUPLICATE_ROUTING_SCORE_MULTIPLIER_MESSAGE,
		});
	}

	let updated: typeof tables.routingScoreMultiplier.$inferSelect | undefined;
	try {
		[updated] = await cdb
			.update(tables.routingScoreMultiplier)
			.set({
				provider,
				model,
				scoreMultiplier: new Decimal(body.scoreMultiplier).div(100).toFixed(4),
				reason: body.reason ?? null,
				expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
			})
			.where(eq(tables.routingScoreMultiplier.id, multiplierId))
			.returning();
	} catch (error) {
		if (
			isUniqueViolation(error, "routing_score_multiplier_provider_model_unique")
		) {
			throw new HTTPException(409, {
				message: DUPLICATE_ROUTING_SCORE_MULTIPLIER_MESSAGE,
			});
		}
		throw error;
	}
	if (!updated) {
		throw new HTTPException(404, {
			message: "Routing score multiplier not found",
		});
	}

	return c.json(formatRoutingScoreMultiplier(updated), 200);
});

admin.openapi(getAllOrganizationDiscounts, async (c) => {
	const discounts = await db
		.select({
			id: tables.discount.id,
			organizationId: tables.discount.organizationId,
			organizationName: tables.organization.name,
			provider: tables.discount.provider,
			model: tables.discount.model,
			discountPercent: tables.discount.discountPercent,
			excludedCostTypes: tables.discount.excludedCostTypes,
			reason: tables.discount.reason,
			expiresAt: tables.discount.expiresAt,
			createdAt: tables.discount.createdAt,
			updatedAt: tables.discount.updatedAt,
		})
		.from(tables.discount)
		.leftJoin(
			tables.organization,
			eq(tables.discount.organizationId, tables.organization.id),
		)
		.where(isNotNull(tables.discount.organizationId))
		.orderBy(desc(tables.discount.createdAt));

	return c.json({
		discounts: discounts.map((d) => ({
			...formatDiscount(d),
			organizationName: d.organizationName,
		})),
		total: discounts.length,
	});
});

// --- Organization Discount Handlers ---

admin.openapi(getOrganizationDiscounts, async (c) => {
	const { orgId } = c.req.valid("param");

	// Verify organization exists
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	const discounts = await db
		.select()
		.from(tables.discount)
		.where(eq(tables.discount.organizationId, orgId))
		.orderBy(desc(tables.discount.createdAt));

	return c.json({
		discounts: discounts.map(formatDiscount),
		total: discounts.length,
	});
});

admin.openapi(createOrganizationDiscount, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const body = c.req.valid("json");
	const provider = body.provider ?? null;
	const model = body.model ?? null;

	// Verify organization exists
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	// Validate provider/model
	const validation = await validateProviderAndModel(provider, model);
	if (validation.error) {
		throw new HTTPException(400, { message: validation.error });
	}

	// Convert percentage to decimal (e.g., 30 -> 0.3)
	const discountDecimal = (body.discountPercent / 100).toFixed(4);

	// Check for existing discount
	const existing = await db
		.select({ id: tables.discount.id })
		.from(tables.discount)
		.where(
			and(
				eq(tables.discount.organizationId, orgId),
				provider
					? eq(tables.discount.provider, provider)
					: isNull(tables.discount.provider),
				model
					? eq(tables.discount.model, model)
					: isNull(tables.discount.model),
			),
		)
		.limit(1);

	if (existing.length > 0) {
		throw new HTTPException(409, {
			message: "A discount already exists for this provider/model combination",
		});
	}

	const [created] = await cdb
		.insert(tables.discount)
		.values({
			organizationId: orgId,
			provider,
			model,
			discountPercent: discountDecimal,
			excludedCostTypes: body.excludedCostTypes ?? [],
			reason: body.reason ?? null,
			expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
		})
		.returning();

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "discount.create",
		resourceType: "discount",
		resourceId: created.id,
		metadata: {
			provider,
			model,
			discountPercent: body.discountPercent,
			excludedCostTypes: created.excludedCostTypes,
			reason: created.reason,
			expiresAt: created.expiresAt?.toISOString() ?? null,
			source: "admin",
		},
	});

	return c.json(formatDiscount(created), 201);
});

admin.openapi(deleteOrganizationDiscount, async (c) => {
	const user = c.get("user");
	const { orgId, discountId } = c.req.valid("param");

	const [deleted] = await cdb
		.delete(tables.discount)
		.where(
			and(
				eq(tables.discount.id, discountId),
				eq(tables.discount.organizationId, orgId),
			),
		)
		.returning();

	if (!deleted) {
		throw new HTTPException(404, { message: "Discount not found" });
	}

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "discount.delete",
		resourceType: "discount",
		resourceId: deleted.id,
		metadata: {
			provider: deleted.provider,
			model: deleted.model,
			discountPercent: new Decimal(deleted.discountPercent ?? 0)
				.times(100)
				.toNumber(),
			excludedCostTypes: deleted.excludedCostTypes,
			source: "admin",
		},
	});

	return c.json({ success: true });
});

admin.openapi(updateOrganizationDiscount, async (c) => {
	const user = c.get("user");
	const { orgId, discountId } = c.req.valid("param");
	const { before, updated } = await updateDiscount(
		discountId,
		orgId,
		c.req.valid("json"),
	);

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "discount.update",
		resourceType: "discount",
		resourceId: updated.id,
		metadata: {
			before: formatDiscount(before),
			after: formatDiscount(updated),
			source: "admin",
		},
	});

	return c.json(formatDiscount(updated), 200);
});

// --- Available Options Handler ---

admin.openapi(getAvailableProvidersAndModels, async (c) => {
	return c.json(await getProviderModelOptions());
});

// ==================== Rate Limit Management ====================

const rateLimitSchema = z.object({
	id: z.string(),
	organizationId: z.string().nullable(),
	provider: z.string().nullable(),
	model: z.string().nullable(),
	limitType: z.enum(["rpm", "rpd", "tpm", "tpd"]),
	// Requests for rpm/rpd, prompt + completion tokens for tpm/tpd.
	maxRequests: z.number(),
	enforcement: z.enum(["per_org", "global"]),
	mode: z.enum(["strict", "soft", "lax"]),
	reason: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

const rateLimitsListSchema = z.object({
	rateLimits: z.array(rateLimitSchema),
	total: z.number(),
});

const createRateLimitBodySchema = z.object({
	provider: z.string().nullable().optional(),
	model: z.string().nullable().optional(),
	limitType: z.enum(["rpm", "rpd", "tpm", "tpd"]),
	maxRequests: z.coerce
		.number()
		.int("Limit must be a whole number")
		.min(0, "Limit must be at least 0")
		.max(PG_INTEGER_MAX, `Limit must be at most ${PG_INTEGER_MAX}`),
	enforcement: z.enum(["per_org", "global"]).optional().default("per_org"),
	// Soft preserves session pins; lax also permits explicit provider requests.
	mode: z.enum(["strict", "soft", "lax"]).optional().default("strict"),
	reason: z.string().nullable().optional(),
});

// Org-specific limits are always enforced per-org, so they don't expose the
// enforcement choice.
const createOrganizationRateLimitBodySchema = createRateLimitBodySchema.omit({
	enforcement: true,
});

// --- Global Rate Limits ---

const getGlobalRateLimits = createRoute({
	method: "get",
	path: "/rate-limits",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: rateLimitsListSchema.openapi({}),
				},
			},
			description: "List of global rate limits.",
		},
	},
});

const createGlobalRateLimit = createRoute({
	method: "post",
	path: "/rate-limits",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createRateLimitBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: rateLimitSchema.openapi({}),
				},
			},
			description: "Created global rate limit.",
		},
		400: {
			description: "Invalid rate limit data.",
		},
		409: {
			description:
				"Rate limit already exists for this provider/model/limit type combination.",
		},
	},
});

const updateGlobalRateLimit = createRoute({
	method: "put",
	path: "/rate-limits/{rateLimitId}",
	request: {
		params: z.object({
			rateLimitId: z.string(),
		}),
		body: {
			content: {
				"application/json": { schema: createRateLimitBodySchema.openapi({}) },
			},
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: rateLimitSchema.openapi({}) } },
			description: "Updated rate limit.",
		},
		400: { description: "Invalid rate limit data." },
		404: { description: "Rate limit not found." },
		409: {
			description:
				"A rate limit already exists for this provider/model combination.",
		},
	},
});

const deleteGlobalRateLimit = createRoute({
	method: "delete",
	path: "/rate-limits/{rateLimitId}",
	request: {
		params: z.object({
			rateLimitId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Rate limit deleted.",
		},
		404: {
			description: "Rate limit not found.",
		},
	},
});

// --- Organization Rate Limits ---

const getOrganizationRateLimits = createRoute({
	method: "get",
	path: "/organizations/{orgId}/rate-limits",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: rateLimitsListSchema.openapi({}),
				},
			},
			description: "List of organization rate limits.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

const createOrganizationRateLimit = createRoute({
	method: "post",
	path: "/organizations/{orgId}/rate-limits",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createOrganizationRateLimitBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: rateLimitSchema.openapi({}),
				},
			},
			description: "Created organization rate limit.",
		},
		400: {
			description: "Invalid rate limit data.",
		},
		404: {
			description: "Organization not found.",
		},
		409: {
			description:
				"Rate limit already exists for this provider/model/limit type combination.",
		},
	},
});

const updateOrganizationRateLimit = createRoute({
	method: "put",
	path: "/organizations/{orgId}/rate-limits/{rateLimitId}",
	request: {
		params: z.object({
			orgId: z.string(),
			rateLimitId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createOrganizationRateLimitBodySchema.openapi({}),
				},
			},
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: rateLimitSchema.openapi({}) } },
			description: "Updated rate limit.",
		},
		400: { description: "Invalid rate limit data." },
		404: { description: "Rate limit not found." },
		409: {
			description:
				"A rate limit already exists for this provider/model combination.",
		},
	},
});

const deleteOrganizationRateLimit = createRoute({
	method: "delete",
	path: "/organizations/{orgId}/rate-limits/{rateLimitId}",
	request: {
		params: z.object({
			orgId: z.string(),
			rateLimitId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Rate limit deleted.",
		},
		404: {
			description: "Rate limit not found.",
		},
	},
});

/**
 * {@link validateProviderAndModel}, plus the moderation model: it is outside
 * the catalogue, but `/v1/moderations` is rate limited under its id.
 */
async function validateRateLimitTarget(
	provider: string | null,
	model: string | null,
): Promise<{ error?: string }> {
	if (
		model === MODERATION_MODEL_ID &&
		(provider === null || provider === MODERATION_PROVIDER_ID)
	) {
		return {};
	}
	return await validateProviderAndModel(provider, model);
}

type RateLimitType = z.infer<typeof rateLimitSchema>["limitType"];

// Each row carries one window; the others stay null.
function rateLimitColumns(limitType: RateLimitType, maxRequests: number) {
	return {
		maxRpm: limitType === "rpm" ? maxRequests : null,
		maxRpd: limitType === "rpd" ? maxRequests : null,
		maxTpm: limitType === "tpm" ? maxRequests : null,
		maxTpd: limitType === "tpd" ? maxRequests : null,
	};
}

// Helper to format rate limit for response
function formatRateLimit(r: {
	id: string;
	organizationId: string | null;
	provider: string | null;
	model: string | null;
	maxRpm: number | null;
	maxRpd: number | null;
	maxTpm: number | null;
	maxTpd: number | null;
	enforcement: string;
	mode: "strict" | "soft" | "lax";
	reason: string | null;
	createdAt: Date;
	updatedAt: Date;
}) {
	const limitType: RateLimitType =
		r.maxTpd !== null
			? "tpd"
			: r.maxTpm !== null
				? "tpm"
				: r.maxRpd !== null
					? "rpd"
					: "rpm";
	const maxRequests = r.maxTpd ?? r.maxTpm ?? r.maxRpd ?? r.maxRpm ?? 0;

	return {
		id: r.id,
		organizationId: r.organizationId,
		provider: r.provider,
		model: r.model,
		limitType,
		maxRequests,
		enforcement:
			r.enforcement === "global" ? ("global" as const) : ("per_org" as const),
		mode: r.mode,
		reason: r.reason,
		createdAt: r.createdAt.toISOString(),
		updatedAt: r.updatedAt.toISOString(),
	};
}

async function updateRateLimit(
	rateLimitId: string,
	organizationId: string | null,
	body: z.infer<typeof createRateLimitBodySchema>,
) {
	const scope = and(
		eq(tables.rateLimit.id, rateLimitId),
		organizationId === null
			? isNull(tables.rateLimit.organizationId)
			: eq(tables.rateLimit.organizationId, organizationId),
	);

	try {
		return await db.transaction(async (tx) => {
			const [before] = await tx
				.select()
				.from(tables.rateLimit)
				.where(scope)
				.for("update");
			if (!before) {
				throw new HTTPException(404, { message: "Rate limit not found" });
			}

			const provider = body.provider ?? null;
			const model = body.model ?? null;
			const validation = await validateRateLimitTarget(provider, model);
			if (validation.error) {
				throw new HTTPException(400, { message: validation.error });
			}

			const [updated] = await tx
				.update(tables.rateLimit)
				.set({
					provider,
					model,
					...rateLimitColumns(body.limitType, body.maxRequests),
					enforcement: body.enforcement,
					mode: body.mode,
					reason: body.reason ?? null,
				})
				.where(scope)
				.returning();
			return { before, updated };
		});
	} catch (error) {
		if (isUniqueViolation(error, "rate_limit_org_provider_model_unique")) {
			throw new HTTPException(409, {
				message:
					"A rate limit already exists for this provider/model/limit type combination",
			});
		}
		throw error;
	}
}

// --- Global Rate Limit Handlers ---

admin.openapi(getGlobalRateLimits, async (c) => {
	const rateLimits = await db
		.select()
		.from(tables.rateLimit)
		.where(isNull(tables.rateLimit.organizationId))
		.orderBy(desc(tables.rateLimit.createdAt));

	return c.json({
		rateLimits: rateLimits.map(formatRateLimit),
		total: rateLimits.length,
	});
});

admin.openapi(createGlobalRateLimit, async (c) => {
	const body = c.req.valid("json");
	const provider = body.provider ?? null;
	const model = body.model ?? null;

	// Validate provider/model
	const validation = await validateRateLimitTarget(provider, model);
	if (validation.error) {
		throw new HTTPException(400, { message: validation.error });
	}

	const [created] = await db
		.insert(tables.rateLimit)
		.values({
			organizationId: null,
			provider,
			model,
			...rateLimitColumns(body.limitType, body.maxRequests),
			enforcement: body.enforcement,
			mode: body.mode,
			reason: body.reason ?? null,
		})
		.onConflictDoNothing()
		.returning();

	if (!created) {
		throw new HTTPException(409, {
			message:
				"A rate limit already exists for this provider/model/limit type combination",
		});
	}

	return c.json(formatRateLimit(created), 201);
});

admin.openapi(updateGlobalRateLimit, async (c) => {
	const { rateLimitId } = c.req.valid("param");
	const { updated } = await updateRateLimit(
		rateLimitId,
		null,
		c.req.valid("json"),
	);
	return c.json(formatRateLimit(updated), 200);
});

admin.openapi(deleteGlobalRateLimit, async (c) => {
	const { rateLimitId } = c.req.valid("param");

	const [deleted] = await db
		.delete(tables.rateLimit)
		.where(
			and(
				eq(tables.rateLimit.id, rateLimitId),
				isNull(tables.rateLimit.organizationId),
			),
		)
		.returning({ id: tables.rateLimit.id });

	if (!deleted) {
		throw new HTTPException(404, { message: "Rate limit not found" });
	}

	return c.json({ success: true });
});

// --- Credit Purchase Kill Switch ---

const creditPurchaseBlockSchema = z
	.object({
		// Effective state (env override OR admin toggle).
		blocked: z.boolean(),
		// True when DISABLE_NEW_ORG_CREDIT_PURCHASES forces the block on, in
		// which case the admin toggle cannot turn it off.
		envForced: z.boolean(),
	})
	.openapi({});

const getCreditPurchaseBlock = createRoute({
	method: "get",
	path: "/settings/credit-purchase-block",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: creditPurchaseBlockSchema,
				},
			},
			description:
				"Whether credit purchases for new organizations are blocked.",
		},
	},
});

const updateCreditPurchaseBlock = createRoute({
	method: "put",
	path: "/settings/credit-purchase-block",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({ blocked: z.boolean() }).openapi({}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: creditPurchaseBlockSchema,
				},
			},
			description: "Updated credit purchase block state.",
		},
	},
});

admin.openapi(getCreditPurchaseBlock, async (c) => {
	return c.json({
		blocked: await isCreditPurchaseBlockEnabled(),
		envForced: isCreditPurchaseBlockForcedByEnv(),
	});
});

admin.openapi(updateCreditPurchaseBlock, async (c) => {
	const { blocked } = c.req.valid("json");

	await db
		.insert(tables.systemSetting)
		.values({ id: CREDIT_PURCHASE_BLOCK_SETTING_ID, enabled: blocked })
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { enabled: blocked, updatedAt: new Date() },
		});

	return c.json({
		blocked: await isCreditPurchaseBlockEnabled(),
		envForced: isCreditPurchaseBlockForcedByEnv(),
	});
});

// --- Daily model verification scope ---

const dailyVerificationScopeSchema = z
	.object({
		// Off: daily verification covers Airside listings only.
		includeCatalogue: z.boolean(),
	})
	.openapi({});

async function getDailyVerificationIncludesCatalogue(): Promise<boolean> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: DAILY_VERIFICATION_CATALOGUE_SETTING_ID },
	});
	return setting?.enabled ?? false;
}

const getDailyVerificationScope = createRoute({
	method: "get",
	path: "/settings/daily-verification-scope",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": { schema: dailyVerificationScopeSchema },
			},
			description: "Which mappings the daily model verification covers.",
		},
	},
});

const updateDailyVerificationScope = createRoute({
	method: "put",
	path: "/settings/daily-verification-scope",
	request: {
		body: {
			content: {
				"application/json": { schema: dailyVerificationScopeSchema },
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: dailyVerificationScopeSchema },
			},
			description: "Updated daily model verification scope.",
		},
	},
});

admin.openapi(getDailyVerificationScope, async (c) => {
	return c.json({
		includeCatalogue: await getDailyVerificationIncludesCatalogue(),
	});
});

admin.openapi(updateDailyVerificationScope, async (c) => {
	const { includeCatalogue } = c.req.valid("json");
	await db
		.insert(tables.systemSetting)
		.values({
			id: DAILY_VERIFICATION_CATALOGUE_SETTING_ID,
			enabled: includeCatalogue,
		})
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { enabled: includeCatalogue, updatedAt: new Date() },
		});
	return c.json({
		includeCatalogue: await getDailyVerificationIncludesCatalogue(),
	});
});

// --- Stored responses in object storage ---

const responsesArchiveSchema = z.object({ enabled: z.boolean() }).openapi({});

async function isResponsesArchiveEnabled(): Promise<boolean> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: RESPONSES_ARCHIVE_SETTING_ID },
	});
	return setting?.enabled ?? false;
}

const getResponsesArchive = createRoute({
	method: "get",
	path: "/settings/responses-archive",
	request: {},
	responses: {
		200: {
			content: { "application/json": { schema: responsesArchiveSchema } },
			description: "Whether stored responses move to object storage.",
		},
	},
});

const updateResponsesArchive = createRoute({
	method: "put",
	path: "/settings/responses-archive",
	request: {
		body: {
			content: { "application/json": { schema: responsesArchiveSchema } },
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: responsesArchiveSchema } },
			description: "Updated stored responses setting.",
		},
	},
});

admin.openapi(getResponsesArchive, async (c) => {
	return c.json({ enabled: await isResponsesArchiveEnabled() });
});

admin.openapi(updateResponsesArchive, async (c) => {
	const { enabled } = c.req.valid("json");
	await db
		.insert(tables.systemSetting)
		.values({ id: RESPONSES_ARCHIVE_SETTING_ID, enabled })
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { enabled, updatedAt: new Date() },
		});
	return c.json({ enabled: await isResponsesArchiveEnabled() });
});

// --- Tiered gateway content filter ---

const contentFilterSettingsResponseSchema = z
	.object({
		enabled: z.boolean(),
		sampleRatePercent: z.number(),
		enforce: z.boolean(),
		enforceSampleRatePercent: z.number(),
		enforceEnterprise: z.boolean(),
		classifier: z.enum(CONTENT_FILTER_CLASSIFIERS),
		shadowClassifiers: z.array(z.enum(CONTENT_FILTER_CLASSIFIERS)),
		decidingFailureFallback: z.enum(CONTENT_FILTER_FALLBACK_MODES),
		decidingFailureFallbackGroups: z.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS)),
		internalScope: z.enum(CONTENT_FILTER_INTERNAL_SCOPES),
		openaiScope: z.enum(CONTENT_FILTER_INTERNAL_SCOPES),
		spreadModerationKeys: z.boolean(),
		moderateImages: z.boolean(),
		moderateEmbeddings: z.boolean(),
		blockGroups: z.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS)).nullable(),
		additionalBlockGroups: z.array(
			z.enum(CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS),
		),
		csamScoreThreshold: z.number(),
		// Null: same as `csamScoreThreshold`.
		csamBlockScoreThreshold: z.number().nullable(),
		lowTrustImageMinorsThreshold: z.number().nullable(),
		preserveFlaggedPayloads: z.boolean(),
		preserveFlaggedPayloadsEnterprise: z.boolean(),
		preserveFlaggedGroups: z.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS)),
		preserveFlaggedImages: z.boolean(),
		preserveImagesMinorsThreshold: z.number(),
		hashFlaggedPayloadImages: z.boolean(),
		storeImageHashes: z.boolean(),
		storeVideoHashes: z.boolean(),
		childSafetyReview: childSafetyReviewSettingsSchema,
		imageSafety: imageSafetySettingsSchema,
		videoSafety: videoSafetySettingsSchema,
		lowTrustSexualImages: lowTrustSexualImagesSettingsSchema,
		providers: z.array(
			z.object({
				id: z.string(),
				name: z.string(),
				color: z.string().nullable(),
				status: z.enum(["active", "inactive"]),
				// `unknown`: a stored id that is neither in the catalogue nor a
				// database row.
				source: z.enum(["catalogue", "database", "unknown"]),
				// Share of the last hour's requests on platform keys, every
				// endpoint included. Null while inactive or without a count.
				recentRequestShare: z.number().nullable(),
				enabled: z.boolean(),
				enforced: z.boolean(),
				devPassEnforced: z.boolean(),
			}),
		),
	})
	.openapi({});

const getContentFilterSettingsRoute = createRoute({
	method: "get",
	path: "/settings/content-filter",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": { schema: contentFilterSettingsResponseSchema },
			},
			description:
				"Tiered gateway content filter settings and every provider's enabled state.",
		},
	},
});

const updateContentFilterSettingsRoute = createRoute({
	method: "put",
	path: "/settings/content-filter",
	request: {
		body: {
			content: {
				"application/json": {
					// Optional so a save from an older admin build keeps the stored value.
					schema: contentFilterSettingsSchema.extend({
						providerEdits: contentFilterProviderEditsSchema.optional(),
						providerIds: z.array(z.string()).optional(),
						enforceProviderIds: z.array(z.string()).optional(),
						devPassEnforceProviderIds: z.array(z.string()).optional(),
						moderateEmbeddings: z.boolean().optional(),
						spreadModerationKeys: z.boolean().optional(),
						decidingFailureFallback: z
							.enum(CONTENT_FILTER_FALLBACK_MODES)
							.optional(),
						decidingFailureFallbackGroups: z
							.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS))
							.optional(),
						additionalBlockGroups: z
							.array(z.enum(CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS))
							.optional(),
						preserveFlaggedPayloadsEnterprise: z.boolean().optional(),
						preserveFlaggedGroups: z
							.array(z.enum(CONTENT_FILTER_BLOCK_GROUPS))
							.optional(),
						preserveFlaggedImages: z.boolean().optional(),
						hashFlaggedPayloadImages: z.boolean().optional(),
						storeImageHashes: z.boolean().optional(),
						storeVideoHashes: z.boolean().optional(),
						preserveImagesMinorsThreshold: z
							.number()
							.min(CHILD_SAFETY_MIN_THRESHOLD)
							.max(1)
							.optional(),
						childSafetyReview: childSafetyReviewSettingsSchema.optional(),
						imageSafety: imageSafetySettingsSchema.optional(),
						videoSafety: videoSafetySettingsSchema.optional(),
						lowTrustSexualImages: lowTrustSexualImagesSettingsSchema.optional(),
						// Null clears the value back to `csamScoreThreshold`.
						csamBlockScoreThreshold: z.number().min(0).max(1).nullish(),
						lowTrustImageMinorsThreshold: z.number().min(0).max(1).nullish(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: contentFilterSettingsResponseSchema },
			},
			description: "Updated tiered gateway content filter settings.",
		},
	},
});

/** Omitted keeps the stored value; null clears it. */
function keepOrClear(
	input: number | null | undefined,
	stored: number | undefined,
): number | undefined {
	return input === undefined ? stored : (input ?? undefined);
}

async function contentFilterSettingsResponse(settings: ContentFilterSettings) {
	return {
		enabled: settings.enabled,
		sampleRatePercent: settings.sampleRatePercent,
		enforce: settings.enforce,
		enforceSampleRatePercent: settings.enforceSampleRatePercent,
		enforceEnterprise: settings.enforceEnterprise,
		classifier: settings.classifier,
		shadowClassifiers: settings.shadowClassifiers,
		decidingFailureFallback: settings.decidingFailureFallback,
		decidingFailureFallbackGroups: settings.decidingFailureFallbackGroups,
		internalScope: settings.internalScope,
		openaiScope: settings.openaiScope,
		spreadModerationKeys: settings.spreadModerationKeys,
		moderateImages: settings.moderateImages,
		moderateEmbeddings: settings.moderateEmbeddings,
		blockGroups: settings.blockGroups,
		additionalBlockGroups: settings.additionalBlockGroups,
		csamScoreThreshold: settings.csamScoreThreshold,
		csamBlockScoreThreshold: settings.csamBlockScoreThreshold ?? null,
		lowTrustImageMinorsThreshold: settings.lowTrustImageMinorsThreshold ?? null,
		preserveFlaggedPayloads: settings.preserveFlaggedPayloads,
		preserveFlaggedPayloadsEnterprise:
			settings.preserveFlaggedPayloadsEnterprise,
		preserveFlaggedGroups: settings.preserveFlaggedGroups,
		preserveFlaggedImages: settings.preserveFlaggedImages,
		preserveImagesMinorsThreshold: settings.preserveImagesMinorsThreshold,
		hashFlaggedPayloadImages: settings.hashFlaggedPayloadImages,
		storeImageHashes: settings.storeImageHashes,
		storeVideoHashes: settings.storeVideoHashes,
		childSafetyReview: settings.childSafetyReview,
		imageSafety: settings.imageSafety,
		videoSafety: settings.videoSafety,
		lowTrustSexualImages: settings.lowTrustSexualImages,
		providers: await listContentFilterProviders(settings),
	};
}

admin.openapi(getContentFilterSettingsRoute, async (c) => {
	return c.json(
		await contentFilterSettingsResponse(await getContentFilterSettings()),
	);
});

admin.openapi(updateContentFilterSettingsRoute, async (c) => {
	const { providerEdits, ...input } = c.req.valid("json");
	const save = { actor: c.get("user")!, providerEdits };
	const settings = await setContentFilterSettings(save, (stored) => ({
		...input,
		providerIds: input.providerIds ?? stored.providerIds,
		enforceProviderIds: input.enforceProviderIds ?? stored.enforceProviderIds,
		devPassEnforceProviderIds:
			input.devPassEnforceProviderIds ?? stored.devPassEnforceProviderIds,
		moderateEmbeddings: input.moderateEmbeddings ?? stored.moderateEmbeddings,
		spreadModerationKeys:
			input.spreadModerationKeys ?? stored.spreadModerationKeys,
		decidingFailureFallback:
			input.decidingFailureFallback ?? stored.decidingFailureFallback,
		decidingFailureFallbackGroups:
			input.decidingFailureFallbackGroups ??
			stored.decidingFailureFallbackGroups,
		additionalBlockGroups:
			input.additionalBlockGroups ?? stored.additionalBlockGroups,
		preserveFlaggedPayloadsEnterprise:
			input.preserveFlaggedPayloadsEnterprise ??
			stored.preserveFlaggedPayloadsEnterprise,
		preserveFlaggedGroups:
			input.preserveFlaggedGroups ?? stored.preserveFlaggedGroups,
		preserveFlaggedImages:
			input.preserveFlaggedImages ?? stored.preserveFlaggedImages,
		preserveImagesMinorsThreshold:
			input.preserveImagesMinorsThreshold ??
			stored.preserveImagesMinorsThreshold,
		hashFlaggedPayloadImages:
			input.hashFlaggedPayloadImages ?? stored.hashFlaggedPayloadImages,
		storeImageHashes: input.storeImageHashes ?? stored.storeImageHashes,
		storeVideoHashes: input.storeVideoHashes ?? stored.storeVideoHashes,
		childSafetyReview: input.childSafetyReview ?? stored.childSafetyReview,
		imageSafety: input.imageSafety ?? stored.imageSafety,
		videoSafety: input.videoSafety ?? stored.videoSafety,
		lowTrustSexualImages:
			input.lowTrustSexualImages ?? stored.lowTrustSexualImages,
		csamBlockScoreThreshold: keepOrClear(
			input.csamBlockScoreThreshold,
			stored.csamBlockScoreThreshold,
		),
		lowTrustImageMinorsThreshold: keepOrClear(
			input.lowTrustImageMinorsThreshold,
			stored.lowTrustImageMinorsThreshold,
		),
	}));
	return c.json(await contentFilterSettingsResponse(settings));
});

// The EU gateway's settings (`content_filter_eu`): internal classifier only,
// so the classifier, shadows, image moderation and flagged payload copies are
// fixed and not accepted here.
const getEuContentFilterSettingsRoute = createRoute({
	method: "get",
	path: "/settings/content-filter/eu",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": { schema: contentFilterSettingsResponseSchema },
			},
			description:
				"EU gateway content filter settings and every provider's enabled state.",
		},
	},
});

const updateEuContentFilterSettingsRoute = createRoute({
	method: "put",
	path: "/settings/content-filter/eu",
	request: {
		body: {
			content: {
				// Omitted fields keep the stored value.
				"application/json": {
					schema: euContentFilterSettingsInputSchema.extend({
						providerEdits: contentFilterProviderEditsSchema.optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: contentFilterSettingsResponseSchema },
			},
			description: "Updated EU gateway content filter settings.",
		},
	},
});

admin.openapi(getEuContentFilterSettingsRoute, async (c) => {
	return c.json(
		await contentFilterSettingsResponse(await getEuContentFilterSettings()),
	);
});

admin.openapi(updateEuContentFilterSettingsRoute, async (c) => {
	const { providerEdits, ...input } = c.req.valid("json");
	const save = { actor: c.get("user")!, providerEdits };
	const settings = await setEuContentFilterSettings(save, input);
	return c.json(await contentFilterSettingsResponse(settings));
});

// --- Signup Country Blocking ---

const blockedSignupCountriesSchema = z
	.object({
		countries: z.array(z.string()),
	})
	.openapi({});

const getBlockedSignupCountriesRoute = createRoute({
	method: "get",
	path: "/settings/blocked-signup-countries",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: blockedSignupCountriesSchema,
				},
			},
			description: "Countries whose sign-ups are blocked.",
		},
	},
});

const updateBlockedSignupCountries = createRoute({
	method: "put",
	path: "/settings/blocked-signup-countries",
	request: {
		body: {
			content: {
				"application/json": {
					schema: blockedSignupCountriesSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: blockedSignupCountriesSchema,
				},
			},
			description: "Updated blocked sign-up countries.",
		},
	},
});

admin.openapi(getBlockedSignupCountriesRoute, async (c) => {
	return c.json({ countries: await getBlockedSignupCountries() });
});

admin.openapi(updateBlockedSignupCountries, async (c) => {
	const { countries } = c.req.valid("json");

	const invalid = countries
		.map((country) => country.trim())
		.filter(
			(country) => country && normalizeCountryCodes([country]).length === 0,
		);
	if (invalid.length > 0) {
		throw new HTTPException(400, {
			message: `Invalid ISO 3166-1 alpha-2 country code(s): ${invalid.join(", ")}`,
		});
	}

	return c.json({ countries: await setBlockedSignupCountries(countries) });
});

// --- Signup Email Domain Blocking ---

const blockedSignupEmailDomainsSchema = z
	.object({ domains: z.array(z.string()) })
	.openapi({});

const getBlockedSignupEmailDomainsRoute = createRoute({
	method: "get",
	path: "/settings/blocked-signup-email-domains",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": { schema: blockedSignupEmailDomainsSchema },
			},
			description:
				"Email domains whose sign-ups are blocked, including subdomains.",
		},
	},
});

const updateBlockedSignupEmailDomainsRoute = createRoute({
	method: "put",
	path: "/settings/blocked-signup-email-domains",
	request: {
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.object({
						domains: z.array(blockedEmailDomainSchema).max(10000),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: blockedSignupEmailDomainsSchema },
			},
			description: "Updated blocked sign-up email domains.",
		},
	},
});

admin.openapi(getBlockedSignupEmailDomainsRoute, async (c) => {
	return c.json({ domains: await getBlockedSignupEmailDomains() });
});

admin.openapi(updateBlockedSignupEmailDomainsRoute, async (c) => {
	return c.json({
		domains: await setBlockedSignupEmailDomains(c.req.valid("json").domains),
	});
});

// --- Forced 3D Secure ---

const forceThreeDSecureModeSchema = z.enum(["off", "any", "challenge"]);

const forceThreeDSecureSchema = z
	.object({
		// The stored admin setting.
		mode: forceThreeDSecureModeSchema,
		// Set when STRIPE_FORCE_3DS overrides the admin setting, in which case
		// `mode` is stored but not what customers actually get.
		envOverride: forceThreeDSecureModeSchema.nullable(),
		// What card flows actually request right now.
		effectiveMode: forceThreeDSecureModeSchema,
	})
	.openapi({});

async function forceThreeDSecureState() {
	const mode = await getForcedThreeDSecureMode();
	const envOverride = getThreeDSecureEnvOverride() ?? null;
	return {
		mode,
		envOverride,
		effectiveMode: envOverride ?? mode,
	};
}

const getForceThreeDSecure = createRoute({
	method: "get",
	path: "/settings/force-3ds",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: forceThreeDSecureSchema,
				},
			},
			description:
				"3D Secure level requested on customer-present card payments.",
		},
	},
});

const updateForceThreeDSecure = createRoute({
	method: "put",
	path: "/settings/force-3ds",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({ mode: forceThreeDSecureModeSchema }).openapi({}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: forceThreeDSecureSchema,
				},
			},
			description: "Updated 3D Secure setting.",
		},
	},
});

admin.openapi(getForceThreeDSecure, async (c) => {
	return c.json(await forceThreeDSecureState());
});

admin.openapi(updateForceThreeDSecure, async (c) => {
	const { mode } = c.req.valid("json");

	await setForcedThreeDSecureMode(mode);

	return c.json(await forceThreeDSecureState());
});

// --- Sign-in protection ---

const signInProtectionModesSchema = z.object({
	accountLimit: z.enum(ACCOUNT_LIMIT_MODES),
	brake: z.enum(BRAKE_MODES),
	verification: z.enum(VERIFICATION_MODES),
	newDeviceAlerts: z.boolean(),
	reservedDomains: z.boolean(),
	unverifiedActions: z.enum(UNVERIFIED_ACTION_MODES),
	unverifiedKeys: z.enum(UNVERIFIED_KEY_MODES),
});

const signInProtectionSchema = z
	.object({
		// The stored admin setting.
		stored: signInProtectionModesSchema.extend({
			verificationSince: z.string().nullable(),
			unverifiedActionsSince: z.string().nullable(),
		}),
		// Env variables that override the stored setting, per measure.
		envOverrides: signInProtectionModesSchema.partial(),
		// Email verification needs the hosted mail setup; self-hosted ignores it.
		hosted: z.boolean(),
		// Whether verification mail can go out. Without it the unverified-account
		// measures are inert.
		canVerifyEmails: z.boolean(),
		// What `reservedDomains` reserves when on.
		reservedSignupDomains: z.array(z.string()),
	})
	.openapi({});

async function signInProtectionState() {
	const { verificationSince: _since, ...envOverrides } =
		getSignInProtectionEnvOverrides();
	return {
		stored: await getStoredSignInProtection(),
		envOverrides,
		hosted: process.env.HOSTED === "true",
		canVerifyEmails: canVerifyEmails(),
		reservedSignupDomains: getReservedSignupDomains(true),
	};
}

const getSignInProtectionRoute = createRoute({
	method: "get",
	path: "/settings/sign-in-protection",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": { schema: signInProtectionSchema },
			},
			description: "Sign-in protection measures and their modes.",
		},
	},
});

const updateSignInProtectionRoute = createRoute({
	method: "put",
	path: "/settings/sign-in-protection",
	request: {
		body: {
			content: {
				"application/json": {
					schema: signInProtectionModesSchema.partial().openapi({}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: signInProtectionSchema },
			},
			description: "Updated sign-in protection.",
		},
	},
});

admin.openapi(getSignInProtectionRoute, async (c) => {
	return c.json(await signInProtectionState());
});

admin.openapi(updateSignInProtectionRoute, async (c) => {
	const update = c.req.valid("json");
	// The gateway cannot tell whether mail is set up, so a mode that would lock
	// accounts out for good is never stored.
	if (
		[update.unverifiedActions, update.unverifiedKeys].some(
			(mode) => mode !== undefined && mode !== "off",
		) &&
		!canVerifyEmails()
	) {
		throw new HTTPException(400, {
			message:
				"This deployment cannot send verification emails, so unverified accounts could never verify. Set up email delivery first.",
		});
	}
	await setSignInProtection(update);
	return c.json(await signInProtectionState());
});

// --- Model error-rate Discord alerts ---

const getModelErrorRateAlertsRoute = createRoute({
	method: "get",
	path: "/settings/model-error-rate-alerts",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: modelErrorRateAlertsSettingsSchema,
				},
			},
			description: "Model error-rate Discord alert rules.",
		},
	},
});

const updateModelErrorRateAlertsRoute = createRoute({
	method: "put",
	path: "/settings/model-error-rate-alerts",
	request: {
		body: {
			content: {
				"application/json": {
					schema: modelErrorRateAlertsSettingsSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: modelErrorRateAlertsSettingsSchema,
				},
			},
			description: "Updated model error-rate Discord alert rules.",
		},
	},
});

admin.openapi(getModelErrorRateAlertsRoute, async (c) => {
	return c.json(await getModelErrorRateAlertsSettings());
});

admin.openapi(updateModelErrorRateAlertsRoute, async (c) => {
	return c.json(await setModelErrorRateAlertsSettings(c.req.valid("json")));
});

// --- Announcement Banner ---

const systemBannerSchema = z
	.object({
		// Whether the banner is currently shown on the public sites.
		enabled: z.boolean(),
		message: z.string(),
		severity: z.enum(SYSTEM_BANNER_SEVERITIES),
		linkUrl: z.string().nullable(),
		linkLabel: z.string().nullable(),
	})
	.openapi({});

function systemBannerResponse(setting: {
	enabled: boolean;
	banner: SystemBanner | null;
}) {
	return {
		enabled: setting.enabled,
		message: setting.banner?.message ?? "",
		severity: setting.banner?.severity ?? ("info" as const),
		linkUrl: setting.banner?.linkUrl ?? null,
		linkLabel: setting.banner?.linkLabel ?? null,
	};
}

const getSystemBanner = createRoute({
	method: "get",
	path: "/settings/banner",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: systemBannerSchema,
				},
			},
			description: "The stored announcement banner.",
		},
	},
});

const updateSystemBanner = createRoute({
	method: "put",
	path: "/settings/banner",
	request: {
		body: {
			content: {
				"application/json": {
					schema: systemBannerSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: systemBannerSchema,
				},
			},
			description: "Updated announcement banner.",
		},
	},
});

admin.openapi(getSystemBanner, async (c) => {
	return c.json(systemBannerResponse(await getSystemBannerSetting()));
});

admin.openapi(updateSystemBanner, async (c) => {
	const body = c.req.valid("json");

	if (body.enabled && !body.message.trim()) {
		throw new HTTPException(400, {
			message: "A banner needs a message before it can be enabled.",
		});
	}

	const linkUrl = body.linkUrl?.trim() || null;
	if (linkUrl && !isValidSystemBannerLink(linkUrl)) {
		throw new HTTPException(400, {
			message:
				"The banner link must be an absolute https URL, e.g. https://status.llmgateway.io.",
		});
	}

	return c.json(
		systemBannerResponse(await setSystemBannerSetting({ ...body, linkUrl })),
	);
});

// --- Flagged (high-risk) Accounts ---

const flaggedAccountSchema = z
	.object({
		userId: z.string(),
		email: z.string(),
		name: z.string().nullable(),
		emailVerified: z.boolean(),
		createdAt: z.string(),
		riskStatus: z.enum(["flagged", "approved"]),
		flaggedAt: z.string().nullable(),
		source: z.enum(["signup", "email_verification"]).nullable(),
		ipAddress: z.string().nullable(),
		abuseConfidenceScore: z.number().nullable(),
		totalReports: z.number().nullable(),
		countryCode: z.string().nullable(),
		usageType: z.string().nullable(),
		isp: z.string().nullable(),
		isTor: z.boolean(),
		reviewedAt: z.string().nullable(),
		reviewedBy: z.string().nullable(),
		archivedAt: z.string().nullable(),
		organizations: z.array(
			z.object({
				id: z.string(),
				name: z.string(),
				kind: z.string(),
				plan: z.string(),
				status: z.string().nullable(),
				credits: z.string(),
				riskFlagged: z.boolean(),
			}),
		),
	})
	.openapi({});

const getFlaggedAccounts = createRoute({
	method: "get",
	path: "/flagged-accounts",
	request: {
		query: z.object({
			status: z.enum(["flagged", "approved", "all"]).optional(),
			search: z.string().optional(),
			limit: z.coerce.number().min(1).max(200).optional(),
			archived: z
				.enum(["true", "false"])
				.default("false")
				.transform((value) => value === "true")
				.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							accounts: z.array(flaggedAccountSchema),
							flaggedCount: z.number(),
							approvedCount: z.number(),
							archivedCount: z.number(),
						})
						.openapi({}),
				},
			},
			description: "Accounts flagged as high risk by the abuse-IP check.",
		},
	},
});

const approveFlaggedAccount = createRoute({
	method: "post",
	path: "/flagged-accounts/{userId}/approve",
	request: {
		params: z.object({ userId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							success: z.boolean(),
							organizationIds: z.array(z.string()),
						})
						.openapi({}),
				},
			},
			description: "Account activated; its organizations are unblocked.",
		},
	},
});

const archiveFlaggedAccount = createRoute({
	method: "patch",
	path: "/flagged-accounts/{userId}/archive",
	request: {
		params: z.object({ userId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ archived: z.boolean() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Flagged account archived or restored.",
		},
		404: {
			description: "Flagged account not found.",
		},
	},
});

admin.openapi(getFlaggedAccounts, async (c) => {
	const {
		status = "flagged",
		search,
		limit = 100,
		archived = false,
	} = c.req.valid("query");

	const filters = [
		ne(tables.user.riskStatus, "none"),
		archived
			? isNotNull(tables.user.riskArchivedAt)
			: isNull(tables.user.riskArchivedAt),
	];
	if (status !== "all") {
		filters.push(eq(tables.user.riskStatus, status));
	}
	const term = search?.trim();
	if (term) {
		filters.push(
			or(
				sql`${tables.user.email} ILIKE ${`%${term}%`}`,
				sql`${tables.user.name} ILIKE ${`%${term}%`}`,
			)!,
		);
	}

	const users = await db
		.select({
			id: tables.user.id,
			email: tables.user.email,
			name: tables.user.name,
			emailVerified: tables.user.emailVerified,
			createdAt: tables.user.createdAt,
			riskStatus: tables.user.riskStatus,
			riskFlaggedAt: tables.user.riskFlaggedAt,
			riskFlagSource: tables.user.riskFlagSource,
			riskFlagIp: tables.user.riskFlagIp,
			riskFlagDetails: tables.user.riskFlagDetails,
			riskReviewedAt: tables.user.riskReviewedAt,
			riskReviewedBy: tables.user.riskReviewedBy,
			riskArchivedAt: tables.user.riskArchivedAt,
		})
		.from(tables.user)
		.where(and(...filters))
		.orderBy(desc(tables.user.riskFlaggedAt))
		.limit(limit);

	const userIds = users.map((user) => user.id);
	const memberships = userIds.length
		? await db
				.select({
					userId: tables.userOrganization.userId,
					id: tables.organization.id,
					name: tables.organization.name,
					kind: tables.organization.kind,
					plan: tables.organization.plan,
					status: tables.organization.status,
					credits: tables.organization.credits,
					riskFlagged: tables.organization.riskFlagged,
				})
				.from(tables.userOrganization)
				.innerJoin(
					tables.organization,
					eq(tables.organization.id, tables.userOrganization.organizationId),
				)
				.where(inArray(tables.userOrganization.userId, userIds))
		: [];

	const activeCounts = await db
		.select({
			riskStatus: tables.user.riskStatus,
			count: sql<number>`count(*)::int`,
		})
		.from(tables.user)
		.where(
			and(
				ne(tables.user.riskStatus, "none"),
				isNull(tables.user.riskArchivedAt),
			),
		)
		.groupBy(tables.user.riskStatus);
	const [archivedCount] = await db
		.select({ count: sql<number>`count(*)::int` })
		.from(tables.user)
		.where(
			and(
				ne(tables.user.riskStatus, "none"),
				isNotNull(tables.user.riskArchivedAt),
			),
		);

	return c.json({
		accounts: users.map((user) => {
			const details = user.riskFlagDetails;
			return {
				userId: user.id,
				email: user.email,
				name: user.name,
				emailVerified: user.emailVerified,
				createdAt: user.createdAt.toISOString(),
				riskStatus: user.riskStatus as "flagged" | "approved",
				flaggedAt: user.riskFlaggedAt?.toISOString() ?? null,
				source: user.riskFlagSource,
				ipAddress: user.riskFlagIp,
				abuseConfidenceScore: details?.abuseConfidenceScore ?? null,
				totalReports: details?.totalReports ?? null,
				countryCode: details?.countryCode ?? null,
				usageType: details?.usageType ?? null,
				isp: details?.isp ?? null,
				isTor: details?.isTor ?? false,
				reviewedAt: user.riskReviewedAt?.toISOString() ?? null,
				reviewedBy: user.riskReviewedBy,
				archivedAt: user.riskArchivedAt?.toISOString() ?? null,
				organizations: memberships
					.filter((membership) => membership.userId === user.id)
					.map(({ userId: _userId, ...organization }) => organization),
			};
		}),
		flaggedCount:
			activeCounts.find((row) => row.riskStatus === "flagged")?.count ?? 0,
		approvedCount:
			activeCounts.find((row) => row.riskStatus === "approved")?.count ?? 0,
		archivedCount: archivedCount?.count ?? 0,
	});
});

admin.openapi(approveFlaggedAccount, async (c) => {
	const { userId } = c.req.valid("param");
	const reviewer = c.get("user")!;

	const result = await approveHighRiskUser({
		userId,
		reviewerId: reviewer.id,
	});
	if (!result) {
		throw new HTTPException(404, { message: "User not found" });
	}

	return c.json({ success: true, organizationIds: result.organizationIds });
});

admin.openapi(archiveFlaggedAccount, async (c) => {
	const { userId } = c.req.valid("param");
	const { archived } = c.req.valid("json");

	const updated = await db
		.update(tables.user)
		.set({ riskArchivedAt: archived ? new Date() : null })
		.where(and(eq(tables.user.id, userId), ne(tables.user.riskStatus, "none")))
		.returning({ id: tables.user.id });

	if (updated.length === 0) {
		throw new HTTPException(404, { message: "Flagged account not found" });
	}

	return c.json({ success: true });
});

// --- Organization Rate Limit Handlers ---

admin.openapi(getOrganizationRateLimits, async (c) => {
	const { orgId } = c.req.valid("param");

	// Verify organization exists
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	const rateLimits = await db
		.select()
		.from(tables.rateLimit)
		.where(eq(tables.rateLimit.organizationId, orgId))
		.orderBy(desc(tables.rateLimit.createdAt));

	return c.json({
		rateLimits: rateLimits.map(formatRateLimit),
		total: rateLimits.length,
	});
});

admin.openapi(createOrganizationRateLimit, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const body = c.req.valid("json");
	const provider = body.provider ?? null;
	const model = body.model ?? null;

	// Verify organization exists
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	// Validate provider/model
	const validation = await validateRateLimitTarget(provider, model);
	if (validation.error) {
		throw new HTTPException(400, { message: validation.error });
	}

	const [created] = await db
		.insert(tables.rateLimit)
		.values({
			organizationId: orgId,
			provider,
			model,
			...rateLimitColumns(body.limitType, body.maxRequests),
			mode: body.mode,
			reason: body.reason ?? null,
		})
		.onConflictDoNothing()
		.returning();

	if (!created) {
		throw new HTTPException(409, {
			message:
				"A rate limit already exists for this provider/model/limit type combination",
		});
	}

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "rate_limit.create",
		resourceType: "rate_limit",
		resourceId: created.id,
		metadata: {
			provider,
			model,
			maxRpm: created.maxRpm,
			maxRpd: created.maxRpd,
			maxTpm: created.maxTpm,
			maxTpd: created.maxTpd,
			mode: created.mode,
			reason: created.reason,
			source: "admin",
		},
	});

	return c.json(formatRateLimit(created), 201);
});

admin.openapi(updateOrganizationRateLimit, async (c) => {
	const user = c.get("user");
	const { orgId, rateLimitId } = c.req.valid("param");
	const { before, updated } = await updateRateLimit(rateLimitId, orgId, {
		...c.req.valid("json"),
		enforcement: "per_org",
	});
	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "rate_limit.update",
		resourceType: "rate_limit",
		resourceId: updated.id,
		metadata: {
			before: formatRateLimit(before),
			after: formatRateLimit(updated),
			source: "admin",
		},
	});
	return c.json(formatRateLimit(updated), 200);
});

admin.openapi(deleteOrganizationRateLimit, async (c) => {
	const user = c.get("user");
	const { orgId, rateLimitId } = c.req.valid("param");

	const [deleted] = await db
		.delete(tables.rateLimit)
		.where(
			and(
				eq(tables.rateLimit.id, rateLimitId),
				eq(tables.rateLimit.organizationId, orgId),
			),
		)
		.returning();

	if (!deleted) {
		throw new HTTPException(404, { message: "Rate limit not found" });
	}

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "rate_limit.delete",
		resourceType: "rate_limit",
		resourceId: deleted.id,
		metadata: {
			provider: deleted.provider,
			model: deleted.model,
			maxRpm: deleted.maxRpm,
			maxRpd: deleted.maxRpd,
			maxTpm: deleted.maxTpm,
			maxTpd: deleted.maxTpd,
			source: "admin",
		},
	});

	return c.json({ success: true });
});

// --- Available Options for Rate Limit Selection ---

const getAvailableRateLimitOptions = createRoute({
	method: "get",
	path: "/rate-limits/options",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							providers: z.array(
								z.object({
									id: z.string(),
									name: z.string(),
									source: z.enum(["catalogue", "airside"]),
								}),
							),
							mappings: z.array(
								z.object({
									providerId: z.string(),
									providerName: z.string(),
									modelId: z.string(),
									modelName: z.string(),
									family: z.string(),
									source: z.enum(["catalogue", "airside"]),
								}),
							),
						})
						.openapi({}),
				},
			},
			description:
				"Available providers and provider/model mappings for rate limit selection.",
		},
	},
});

admin.openapi(getAvailableRateLimitOptions, async (c) => {
	const options = await getProviderModelOptions();
	return c.json({
		...options,
		mappings: [
			...options.mappings,
			{
				providerId: MODERATION_PROVIDER_ID,
				providerName: "OpenAI",
				modelId: MODERATION_MODEL_ID,
				modelName: "OpenAI Moderation",
				family: "openai",
				source: "catalogue" as const,
			},
		],
	});
});

// ==================== Provider & Model Stats ====================

const providerSortBySchema = z.enum([
	"name",
	"status",
	"logsCount",
	"errorsCount",
	"clientErrorsCount",
	"cachedCount",
	"totalCost",
	"avgTimeToFirstToken",
	"throughput",
	"modelCount",
	"updatedAt",
]);
const catalogUsageModeSchema = z.enum(["total", "credits", "api-keys"]);

// Row filters shared by the provider, model and mapping lists. They narrow the
// rows (and `total`) only; the page-level usage totals stay window-wide.
const catalogFilterQueryShape = {
	status: z.enum(["active", "inactive", "all"]).default("all").optional(),
	minRequests: z.coerce.number().min(0).optional(),
	minTokens: z.coerce.number().min(0).optional(),
	minInputTokens: z.coerce.number().min(0).optional(),
	minCachedTokens: z.coerce.number().min(0).optional(),
	minOutputTokens: z.coerce.number().min(0).optional(),
	minCost: z.coerce.number().min(0).optional(),
	minErrorRate: z.coerce.number().min(0).max(100).optional(),
	maxErrorRate: z.coerce.number().min(0).max(100).optional(),
};

type CatalogFilterQuery = Partial<{
	[K in keyof typeof catalogFilterQueryShape]: z.infer<
		(typeof catalogFilterQueryShape)[K]
	>;
}>;

function catalogFilterClause(
	query: CatalogFilterQuery,
	columns: {
		status: AnyColumn;
		logsCount: SQLWrapper;
		clientErrorsCount: SQLWrapper;
		gatewayErrorsCount: SQLWrapper;
		upstreamErrorsCount: SQLWrapper;
		cost: SQLWrapper;
		inputTokens: SQLWrapper;
		cachedTokens: SQLWrapper;
		outputTokens: SQLWrapper;
	},
) {
	const value = (column: SQLWrapper) => sql`COALESCE(${column}, 0)`;
	const input = value(columns.inputTokens);
	const cached = value(columns.cachedTokens);
	const output = value(columns.outputTokens);
	// Same definition as deriveStabilityMetrics: client errors are excluded
	// from both sides, and a row without countable requests reads as 0%.
	const requestCount = sql`GREATEST(${value(columns.logsCount)} - ${value(columns.clientErrorsCount)}, 0)`;
	const errorRate = sql`CASE WHEN ${requestCount} > 0 THEN LEAST(${value(columns.gatewayErrorsCount)} + ${value(columns.upstreamErrorsCount)}, ${requestCount})::float * 100 / ${requestCount} ELSE 0 END`;

	const atLeast = (expr: SQL, min: number | undefined) =>
		min === undefined ? undefined : sql`${expr} >= ${min}`;

	return and(
		query.status && query.status !== "all"
			? eq(columns.status, query.status)
			: undefined,
		atLeast(value(columns.logsCount), query.minRequests),
		atLeast(sql`${input} + ${cached} + ${output}`, query.minTokens),
		atLeast(input, query.minInputTokens),
		atLeast(cached, query.minCachedTokens),
		atLeast(output, query.minOutputTokens),
		atLeast(value(columns.cost), query.minCost),
		atLeast(errorRate, query.minErrorRate),
		query.maxErrorRate === undefined
			? undefined
			: sql`${errorRate} <= ${query.maxErrorRate}`,
	);
}

// Output tokens per second of request time. Prompt tokens are excluded: they
// would inflate the rate by the prompt/output ratio.
function avgThroughputSql(table: {
	totalOutputTokens: AnyColumn;
	totalDuration: AnyColumn;
}) {
	return sql<
		number | null
	>`CASE WHEN SUM(${table.totalDuration}) > 0 THEN SUM(${table.totalOutputTokens})::float * 1000 / SUM(${table.totalDuration}) ELSE NULL END`;
}

function orderNullsLast(column: SQLWrapper, order: "asc" | "desc") {
	return sql`${column} ${sql.raw(order)} nulls last`;
}

function requireCatalogUsageDateRange(
	query: {
		mode?: z.infer<typeof catalogUsageModeSchema>;
		from?: string;
		to?: string;
	},
	ctx: z.RefinementCtx,
) {
	if ((query.mode ?? "total") !== "total" && (!query.from || !query.to)) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: "from and to are required when filtering by usage mode",
			path: !query.from ? ["from"] : ["to"],
		});
	}
}

function rejectProjectScopedCatalogUsageMode(
	query: {
		projectId?: string;
		mode?: z.infer<typeof catalogUsageModeSchema>;
	},
	ctx: z.RefinementCtx,
) {
	if (query.projectId && (query.mode ?? "total") !== "total") {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: "usage mode is not available for project-scoped history",
			path: ["mode"],
		});
	}
}

const providerStatsSchema = z.object({
	id: z.string(),
	name: z.string(),
	color: z.string().nullable(),
	status: z.string(),
	logsCount: z.number(),
	errorsCount: z.number(),
	clientErrorsCount: z.number(),
	gatewayErrorsCount: z.number(),
	upstreamErrorsCount: z.number(),
	cachedCount: z.number(),
	avgTimeToFirstToken: z.number().nullable(),
	throughput: z.number().nullable(),
	modelCount: z.number(),
	totalTokens: z.number(),
	totalCost: z.number(),
	...tokenBreakdownShape,
	updatedAt: z.string(),
});

const providersListSchema = z.object({
	providers: z.array(providerStatsSchema),
	total: z.number(),
	totalTokens: z.number(),
	totalCost: z.number(),
	...tokenBreakdownShape,
});

const getProviderStats = createRoute({
	method: "get",
	path: "/providers",
	request: {
		query: z
			.object({
				sortBy: providerSortBySchema.default("logsCount").optional(),
				sortOrder: sortOrderSchema.default("desc").optional(),
				mode: catalogUsageModeSchema.default("total").optional(),
				from: z.string().optional(),
				to: z.string().optional(),
				...catalogFilterQueryShape,
			})
			.superRefine(requireCatalogUsageDateRange),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: providersListSchema.openapi({}),
				},
			},
			description: "List of providers with stats.",
		},
	},
});

admin.openapi(getProviderStats, async (c) => {
	const query = c.req.valid("query");
	const sortBy = query.sortBy ?? "logsCount";
	const sortOrder = query.sortOrder ?? "desc";
	const mode = query.mode ?? "total";
	const { from, to } = query;

	const modelCountSub = db
		.select({
			providerId: tables.modelProviderMapping.providerId,
			count: sql<number>`COUNT(*)`.as("model_count"),
		})
		.from(tables.modelProviderMapping)
		.groupBy(tables.modelProviderMapping.providerId)
		.as("model_count_sub");

	if (from && to) {
		let startDate: Date;
		let endDateExclusive: Date;
		if (from.includes("T") || from.includes("Z")) {
			startDate = new Date(from);
			endDateExclusive = new Date(to);
		} else {
			startDate = new Date(from + "T00:00:00");
			startDate.setUTCHours(0, 0, 0, 0);
			endDateExclusive = new Date(to + "T00:00:00");
			endDateExclusive.setUTCHours(0, 0, 0, 0);
			endDateExclusive.setDate(endDateExclusive.getDate() + 1);
		}

		// Ranges longer than 24h aggregate the hourly rollup so a full-window
		// scan across every provider doesn't read minute rows.
		const { table: mph, bucket: mphTs } = pickMappingHistoryTable(
			isHourlyRange(startDate, endDateExclusive),
		);
		const providerStatsSub = db
			.select({
				providerId: mph.providerId,
				logsCount: sql<number>`COALESCE(SUM(${mph.logsCount}), 0)`.as(
					"logsCount",
				),
				errorsCount: sql<number>`COALESCE(SUM(${mph.errorsCount}), 0)`.as(
					"errorsCount",
				),
				clientErrorsCount:
					sql<number>`COALESCE(SUM(${mph.clientErrorsCount}), 0)`.as(
						"clientErrorsCount",
					),
				gatewayErrorsCount:
					sql<number>`COALESCE(SUM(${mph.gatewayErrorsCount}), 0)`.as(
						"gatewayErrorsCount",
					),
				upstreamErrorsCount:
					sql<number>`COALESCE(SUM(${mph.upstreamErrorsCount}), 0)`.as(
						"upstreamErrorsCount",
					),
				cachedCount: sql<number>`COALESCE(SUM(${mph.cachedCount}), 0)`.as(
					"cachedCount",
				),
				totalTokens:
					sql<number>`COALESCE(SUM(CAST(${mph.totalTokens} AS NUMERIC)), 0)`.as(
						"totalTokens",
					),
				totalCost:
					sql<number>`COALESCE(SUM(cast(${mph.totalCost} as double precision)), 0)`.as(
						"totalCost",
					),
				// Only streamed requests record a time-to-first-token, so the
				// average divides by the sample count, not the request count.
				// Reasoning-token samples take precedence so thinking mappings
				// aren't measured on their (much later) first content token.
				avgTimeToFirstToken: avgEffectiveTtftSql(mph).as("avgTimeToFirstToken"),
				throughput: avgThroughputSql(mph).as("throughput"),
				...tokenBreakdownSums(mph),
			})
			.from(mph)
			.where(
				and(
					gte(mphTs, startDate),
					lt(mphTs, endDateExclusive),
					mode === "total" ? undefined : eq(mph.usedMode, mode),
					countMappingHistoryOnce(mph, mphTs),
				),
			)
			.groupBy(mph.providerId)
			.as("provider_stats_sub");

		const sortColumnMap = {
			name: tables.provider.name,
			status: tables.provider.status,
			logsCount: sql`COALESCE(${providerStatsSub.logsCount}, 0)`,
			errorsCount: sql`COALESCE(${providerStatsSub.gatewayErrorsCount}, 0) + COALESCE(${providerStatsSub.upstreamErrorsCount}, 0)`,
			clientErrorsCount: sql`COALESCE(${providerStatsSub.clientErrorsCount}, 0)`,
			cachedCount: sql`COALESCE(${providerStatsSub.cachedCount}, 0)`,
			totalCost: sql`COALESCE(${providerStatsSub.totalCost}, 0)`,
			avgTimeToFirstToken:
				mode === "total"
					? sql`COALESCE(${providerStatsSub.avgTimeToFirstToken}, ${tables.provider.avgTimeToFirstReasoningToken}, ${tables.provider.avgTimeToFirstToken})`
					: providerStatsSub.avgTimeToFirstToken,
			throughput: providerStatsSub.throughput,
			modelCount: sql`COALESCE(${modelCountSub.count}, 0)`,
			updatedAt: tables.provider.updatedAt,
		} as const;

		const sortColumn = sortColumnMap[sortBy];

		const [[totalsResult], rows] = await Promise.all([
			db
				.select({
					totalTokens:
						sql<number>`COALESCE(SUM(COALESCE(${providerStatsSub.totalTokens}, 0)), 0)`.as(
							"totalTokens",
						),
					totalCost:
						sql<number>`COALESCE(SUM(COALESCE(cast(${providerStatsSub.totalCost} as double precision), 0)), 0)`.as(
							"totalCost",
						),
					...tokenBreakdownSubTotals(providerStatsSub),
				})
				.from(tables.provider)
				.leftJoin(
					providerStatsSub,
					eq(tables.provider.id, providerStatsSub.providerId),
				),
			db
				.select({
					id: tables.provider.id,
					name: tables.provider.name,
					color: tables.provider.color,
					status: tables.provider.status,
					logsCount: sql<number>`COALESCE(${providerStatsSub.logsCount}, 0)`.as(
						"logsCount",
					),
					errorsCount:
						sql<number>`COALESCE(${providerStatsSub.errorsCount}, 0)`.as(
							"errorsCount",
						),
					clientErrorsCount:
						sql<number>`COALESCE(${providerStatsSub.clientErrorsCount}, 0)`.as(
							"clientErrorsCount",
						),
					gatewayErrorsCount:
						sql<number>`COALESCE(${providerStatsSub.gatewayErrorsCount}, 0)`.as(
							"gatewayErrorsCount",
						),
					upstreamErrorsCount:
						sql<number>`COALESCE(${providerStatsSub.upstreamErrorsCount}, 0)`.as(
							"upstreamErrorsCount",
						),
					cachedCount:
						sql<number>`COALESCE(${providerStatsSub.cachedCount}, 0)`.as(
							"cachedCount",
						),
					avgTimeToFirstToken: sql<number | null>`${
						mode === "total"
							? sql`COALESCE(${providerStatsSub.avgTimeToFirstToken}, ${tables.provider.avgTimeToFirstReasoningToken}, ${tables.provider.avgTimeToFirstToken})`
							: providerStatsSub.avgTimeToFirstToken
					}`.as("avgTimeToFirstToken"),
					throughput: sql<number | null>`${providerStatsSub.throughput}`.as(
						"throughput",
					),
					modelCount: sql<number>`COALESCE(${modelCountSub.count}, 0)`.as(
						"modelCount",
					),
					totalTokens:
						sql<number>`COALESCE(${providerStatsSub.totalTokens}, 0)`.as(
							"totalTokens",
						),
					totalCost: sql<number>`COALESCE(${providerStatsSub.totalCost}, 0)`.as(
						"totalCost",
					),
					...tokenBreakdownFromSub(providerStatsSub),
					updatedAt: tables.provider.updatedAt,
				})
				.from(tables.provider)
				.leftJoin(
					providerStatsSub,
					eq(tables.provider.id, providerStatsSub.providerId),
				)
				.leftJoin(
					modelCountSub,
					eq(tables.provider.id, modelCountSub.providerId),
				)
				.where(
					catalogFilterClause(query, {
						status: tables.provider.status,
						logsCount: providerStatsSub.logsCount,
						clientErrorsCount: providerStatsSub.clientErrorsCount,
						gatewayErrorsCount: providerStatsSub.gatewayErrorsCount,
						upstreamErrorsCount: providerStatsSub.upstreamErrorsCount,
						cost: providerStatsSub.totalCost,
						inputTokens: providerStatsSub.inputTokens,
						cachedTokens: providerStatsSub.cachedTokens,
						outputTokens: providerStatsSub.outputTokens,
					}),
				)
				.orderBy(
					orderNullsLast(sortColumn, sortOrder),
					asc(tables.provider.id),
				),
		]);

		const totalTokensAgg = Number(totalsResult?.totalTokens ?? 0);
		const totalCostAgg = Number(totalsResult?.totalCost ?? 0);

		return c.json({
			providers: rows.map((r) => ({
				id: r.id,
				name: r.name,
				color: r.color,
				status: r.status,
				logsCount: Number(r.logsCount ?? 0),
				errorsCount: Number(r.errorsCount ?? 0),
				clientErrorsCount: Number(r.clientErrorsCount ?? 0),
				gatewayErrorsCount: Number(r.gatewayErrorsCount ?? 0),
				upstreamErrorsCount: Number(r.upstreamErrorsCount ?? 0),
				cachedCount: Number(r.cachedCount ?? 0),
				avgTimeToFirstToken: r.avgTimeToFirstToken,
				throughput: r.throughput,
				modelCount: Number(r.modelCount ?? 0),
				totalTokens: Number(r.totalTokens ?? 0),
				totalCost: Number(r.totalCost ?? 0),
				...toTokenBreakdown(r),
				updatedAt: r.updatedAt.toISOString(),
			})),
			total: rows.length,
			totalTokens: totalTokensAgg,
			totalCost: totalCostAgg,
			...toTokenBreakdown(totalsResult),
		});
	}

	const orderFn = sortOrder === "asc" ? asc : desc;

	const sortColumnMap = {
		name: tables.provider.name,
		status: tables.provider.status,
		logsCount: tables.provider.logsCount,
		errorsCount: sql`${tables.provider.gatewayErrorsCount} + ${tables.provider.upstreamErrorsCount}`,
		clientErrorsCount: tables.provider.clientErrorsCount,
		cachedCount: tables.provider.cachedCount,
		totalCost: sql`0`,
		avgTimeToFirstToken: sql`COALESCE(${tables.provider.avgTimeToFirstReasoningToken}, ${tables.provider.avgTimeToFirstToken})`,
		throughput: sql`0`,
		modelCount: sql`COALESCE(${modelCountSub.count}, 0)`,
		updatedAt: tables.provider.updatedAt,
	} as const;

	const sortColumn = sortColumnMap[sortBy];

	const rows = await db
		.select({
			id: tables.provider.id,
			name: tables.provider.name,
			color: tables.provider.color,
			status: tables.provider.status,
			logsCount: tables.provider.logsCount,
			errorsCount: tables.provider.errorsCount,
			clientErrorsCount: tables.provider.clientErrorsCount,
			gatewayErrorsCount: tables.provider.gatewayErrorsCount,
			upstreamErrorsCount: tables.provider.upstreamErrorsCount,
			cachedCount: tables.provider.cachedCount,
			avgTimeToFirstToken: sql<
				number | null
			>`COALESCE(${tables.provider.avgTimeToFirstReasoningToken}, ${tables.provider.avgTimeToFirstToken})`.as(
				"avgTimeToFirstToken",
			),
			modelCount: sql<number>`COALESCE(${modelCountSub.count}, 0)`.as(
				"modelCount",
			),
			updatedAt: tables.provider.updatedAt,
		})
		.from(tables.provider)
		.leftJoin(modelCountSub, eq(tables.provider.id, modelCountSub.providerId))
		.where(
			catalogFilterClause(query, {
				status: tables.provider.status,
				logsCount: tables.provider.logsCount,
				clientErrorsCount: tables.provider.clientErrorsCount,
				gatewayErrorsCount: tables.provider.gatewayErrorsCount,
				upstreamErrorsCount: tables.provider.upstreamErrorsCount,
				cost: sql`0`,
				inputTokens: sql`0`,
				cachedTokens: sql`0`,
				outputTokens: sql`0`,
			}),
		)
		.orderBy(orderFn(sortColumn), asc(tables.provider.id));

	return c.json({
		providers: rows.map((r) => ({
			id: r.id,
			name: r.name,
			color: r.color,
			status: r.status,
			logsCount: r.logsCount,
			errorsCount: r.errorsCount,
			clientErrorsCount: r.clientErrorsCount,
			gatewayErrorsCount: r.gatewayErrorsCount,
			upstreamErrorsCount: r.upstreamErrorsCount,
			cachedCount: r.cachedCount,
			avgTimeToFirstToken: r.avgTimeToFirstToken,
			throughput: null,
			modelCount: Number(r.modelCount),
			totalTokens: 0,
			totalCost: 0,
			...EMPTY_TOKEN_BREAKDOWN,
			updatedAt: r.updatedAt.toISOString(),
		})),
		total: rows.length,
		totalTokens: 0,
		totalCost: 0,
		...EMPTY_TOKEN_BREAKDOWN,
	});
});

const modelSortBySchema = z.enum([
	"name",
	"family",
	"status",
	"free",
	"logsCount",
	"totalCost",
	"errorsCount",
	"clientErrorsCount",
	"gatewayErrorsCount",
	"upstreamErrorsCount",
	"cachedCount",
	"avgTimeToFirstToken",
	"throughput",
	"providerCount",
	"updatedAt",
]);

const modelStatsSchema = z.object({
	id: z.string(),
	name: z.string(),
	family: z.string(),
	free: z.boolean(),
	stability: z.string(),
	status: z.string(),
	logsCount: z.number(),
	errorsCount: z.number(),
	clientErrorsCount: z.number(),
	gatewayErrorsCount: z.number(),
	upstreamErrorsCount: z.number(),
	cachedCount: z.number(),
	avgTimeToFirstToken: z.number().nullable(),
	throughput: z.number().nullable(),
	providerCount: z.number(),
	totalTokens: z.number(),
	totalCost: z.number(),
	...tokenBreakdownShape,
	updatedAt: z.string(),
});

const modelsListSchema = z.object({
	models: z.array(modelStatsSchema),
	total: z.number(),
	limit: z.number(),
	offset: z.number(),
	totalRequests: z.number(),
	totalTokens: z.number(),
	totalCost: z.number(),
	...tokenBreakdownShape,
});

const getModelStats = createRoute({
	method: "get",
	path: "/models",
	request: {
		query: z
			.object({
				search: z.string().optional(),
				modelId: z.string().optional(),
				family: z.string().optional(),
				sortBy: modelSortBySchema.default("logsCount").optional(),
				sortOrder: sortOrderSchema.default("desc").optional(),
				mode: catalogUsageModeSchema.default("total").optional(),
				limit: z.coerce.number().min(1).max(100).default(50).optional(),
				offset: z.coerce.number().min(0).default(0).optional(),
				from: z.string().optional(),
				to: z.string().optional(),
				...catalogFilterQueryShape,
			})
			.superRefine(requireCatalogUsageDateRange),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: modelsListSchema.openapi({}),
				},
			},
			description: "List of models with stats.",
		},
	},
});

admin.openapi(getModelStats, async (c) => {
	const query = c.req.valid("query");
	const search = query.search;
	const family = query.family;
	const sortBy = query.sortBy ?? "logsCount";
	const sortOrderVal = query.sortOrder ?? "desc";
	const mode = query.mode ?? "total";
	const limit = query.limit ?? 50;
	const offset = query.offset ?? 0;
	const { from, to } = query;

	const conditions = [];
	if (search) {
		const searchLower = search.toLowerCase();
		conditions.push(
			or(
				sql`LOWER(${tables.model.id}) LIKE ${`%${searchLower}%`}`,
				sql`LOWER(${tables.model.name}) LIKE ${`%${searchLower}%`}`,
			),
		);
	}
	if (query.modelId) {
		conditions.push(eq(tables.model.id, query.modelId));
	}
	if (family) {
		conditions.push(eq(tables.model.family, family));
	}
	const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

	if (from && to) {
		let startDate: Date;
		let endDateExclusive: Date;
		if (from.includes("T") || from.includes("Z")) {
			startDate = new Date(from);
			endDateExclusive = new Date(to);
		} else {
			startDate = new Date(from + "T00:00:00");
			startDate.setUTCHours(0, 0, 0, 0);
			endDateExclusive = new Date(to + "T00:00:00");
			endDateExclusive.setUTCHours(0, 0, 0, 0);
			endDateExclusive.setDate(endDateExclusive.getDate() + 1);
		}

		// Ranges longer than 24h aggregate the hourly rollup so a full-window
		// scan across every model doesn't read minute rows.
		const { table: mh, bucket: mhTs } = pickModelHistoryTable(
			isHourlyRange(startDate, endDateExclusive),
		);
		const modelAggSub = db
			.select({
				modelId: mh.modelId,
				logsCount: sql<number>`COALESCE(SUM(${mh.logsCount}), 0)`.as(
					"logsCount",
				),
				errorsCount: sql<number>`COALESCE(SUM(${mh.errorsCount}), 0)`.as(
					"errorsCount",
				),
				clientErrorsCount:
					sql<number>`COALESCE(SUM(${mh.clientErrorsCount}), 0)`.as(
						"clientErrorsCount",
					),
				gatewayErrorsCount:
					sql<number>`COALESCE(SUM(${mh.gatewayErrorsCount}), 0)`.as(
						"gatewayErrorsCount",
					),
				upstreamErrorsCount:
					sql<number>`COALESCE(SUM(${mh.upstreamErrorsCount}), 0)`.as(
						"upstreamErrorsCount",
					),
				cachedCount: sql<number>`COALESCE(SUM(${mh.cachedCount}), 0)`.as(
					"cachedCount",
				),
				avgTimeToFirstToken: avgEffectiveTtftSql(mh).as("avgTimeToFirstToken"),
				throughput: avgThroughputSql(mh).as("throughput"),
				totalTokens:
					sql<number>`COALESCE(SUM(CAST(${mh.totalTokens} AS NUMERIC)), 0)`.as(
						"totalTokens",
					),
				totalCost:
					sql<number>`COALESCE(SUM(cast(${mh.totalCost} as double precision)), 0)`.as(
						"totalCost",
					),
				...tokenBreakdownSums(mh),
			})
			.from(mh)
			.where(
				and(
					gte(mhTs, startDate),
					lt(mhTs, endDateExclusive),
					mode === "total" ? undefined : eq(mh.usedMode, mode),
				),
			)
			.groupBy(mh.modelId)
			.as("model_agg_sub");

		const providerCountSub = db
			.select({
				modelId: tables.modelProviderMapping.modelId,
				count: sql<number>`COUNT(*)`.as("providerCount"),
			})
			.from(tables.modelProviderMapping)
			.groupBy(tables.modelProviderMapping.modelId)
			.as("provider_count_sub");

		const sortColumnMap = {
			name: tables.model.name,
			family: tables.model.family,
			status: tables.model.status,
			free: tables.model.free,
			logsCount: sql`COALESCE(${modelAggSub.logsCount}, 0)`,
			totalCost: sql`COALESCE(${modelAggSub.totalCost}, 0)`,
			errorsCount: sql`GREATEST(COALESCE(${modelAggSub.errorsCount}, 0) - COALESCE(${modelAggSub.clientErrorsCount}, 0), 0)`,
			clientErrorsCount: sql`COALESCE(${modelAggSub.clientErrorsCount}, 0)`,
			gatewayErrorsCount: sql`COALESCE(${modelAggSub.gatewayErrorsCount}, 0)`,
			upstreamErrorsCount: sql`COALESCE(${modelAggSub.upstreamErrorsCount}, 0)`,
			cachedCount: sql`COALESCE(${modelAggSub.cachedCount}, 0)`,
			avgTimeToFirstToken:
				mode === "total"
					? sql`COALESCE(${modelAggSub.avgTimeToFirstToken}, ${tables.model.avgTimeToFirstReasoningToken}, ${tables.model.avgTimeToFirstToken})`
					: modelAggSub.avgTimeToFirstToken,
			throughput: modelAggSub.throughput,
			providerCount: sql`COALESCE(${providerCountSub.count}, 0)`,
			updatedAt: tables.model.updatedAt,
		} as const;

		const sortColumn = sortColumnMap[sortBy];

		const rowsWhereClause = and(
			whereClause,
			catalogFilterClause(query, {
				status: tables.model.status,
				logsCount: modelAggSub.logsCount,
				clientErrorsCount: modelAggSub.clientErrorsCount,
				gatewayErrorsCount: modelAggSub.gatewayErrorsCount,
				upstreamErrorsCount: modelAggSub.upstreamErrorsCount,
				cost: modelAggSub.totalCost,
				inputTokens: modelAggSub.inputTokens,
				cachedTokens: modelAggSub.cachedTokens,
				outputTokens: modelAggSub.outputTokens,
			}),
		);

		const countQuery = db
			.select({ count: sql<number>`COUNT(*)`.as("count") })
			.from(tables.model)
			.leftJoin(modelAggSub, eq(tables.model.id, modelAggSub.modelId))
			.where(rowsWhereClause);

		const totalsQuery = db
			.select({
				totalRequests:
					sql<number>`COALESCE(SUM(COALESCE(${modelAggSub.logsCount}, 0)), 0)`.as(
						"totalRequests",
					),
				totalTokens:
					sql<number>`COALESCE(SUM(COALESCE(${modelAggSub.totalTokens}, 0)), 0)`.as(
						"totalTokens",
					),
				totalCost:
					sql<number>`COALESCE(SUM(COALESCE(cast(${modelAggSub.totalCost} as double precision), 0)), 0)`.as(
						"totalCost",
					),
				...tokenBreakdownSubTotals(modelAggSub),
			})
			.from(tables.model)
			.leftJoin(modelAggSub, eq(tables.model.id, modelAggSub.modelId))
			.where(whereClause);

		const rowsBase = db
			.select({
				id: tables.model.id,
				name: tables.model.name,
				family: tables.model.family,
				free: tables.model.free,
				stability: tables.model.stability,
				status: tables.model.status,
				logsCount: sql<number>`COALESCE(${modelAggSub.logsCount}, 0)`.as(
					"logsCount",
				),
				errorsCount: sql<number>`COALESCE(${modelAggSub.errorsCount}, 0)`.as(
					"errorsCount",
				),
				clientErrorsCount:
					sql<number>`COALESCE(${modelAggSub.clientErrorsCount}, 0)`.as(
						"clientErrorsCount",
					),
				gatewayErrorsCount:
					sql<number>`COALESCE(${modelAggSub.gatewayErrorsCount}, 0)`.as(
						"gatewayErrorsCount",
					),
				upstreamErrorsCount:
					sql<number>`COALESCE(${modelAggSub.upstreamErrorsCount}, 0)`.as(
						"upstreamErrorsCount",
					),
				cachedCount: sql<number>`COALESCE(${modelAggSub.cachedCount}, 0)`.as(
					"cachedCount",
				),
				avgTimeToFirstToken: sql<number | null>`${
					mode === "total"
						? sql`COALESCE(${modelAggSub.avgTimeToFirstToken}, ${tables.model.avgTimeToFirstReasoningToken}, ${tables.model.avgTimeToFirstToken})`
						: modelAggSub.avgTimeToFirstToken
				}`.as("avgTimeToFirstToken"),
				throughput: sql<number | null>`${modelAggSub.throughput}`.as(
					"throughput",
				),
				providerCount: sql<number>`COALESCE(${providerCountSub.count}, 0)`.as(
					"providerCount",
				),
				totalTokens: sql<number>`COALESCE(${modelAggSub.totalTokens}, 0)`.as(
					"totalTokens",
				),
				totalCost: sql<number>`COALESCE(${modelAggSub.totalCost}, 0)`.as(
					"totalCost",
				),
				...tokenBreakdownFromSub(modelAggSub),
				updatedAt: tables.model.updatedAt,
			})
			.from(tables.model);

		const rowsWithStatsJoin = rowsBase.leftJoin(
			modelAggSub,
			eq(tables.model.id, modelAggSub.modelId),
		);

		const [[countResult], [totalsResult], rows] = await Promise.all([
			countQuery,
			totalsQuery,
			rowsWithStatsJoin
				.leftJoin(
					providerCountSub,
					eq(tables.model.id, providerCountSub.modelId),
				)
				.where(rowsWhereClause)
				.orderBy(orderNullsLast(sortColumn, sortOrderVal), asc(tables.model.id))
				.limit(limit)
				.offset(offset),
		]);

		const total = Number(countResult?.count ?? 0);
		const totalTokensAgg = Number(totalsResult?.totalTokens ?? 0);
		const totalCostAgg = Number(totalsResult?.totalCost ?? 0);

		return c.json({
			models: rows.map((r) => ({
				id: r.id,
				name: r.name,
				family: r.family,
				free: r.free,
				stability: r.stability,
				status: r.status,
				logsCount: Number(r.logsCount ?? 0),
				errorsCount: Number(r.errorsCount ?? 0),
				clientErrorsCount: Number(r.clientErrorsCount ?? 0),
				gatewayErrorsCount: Number(r.gatewayErrorsCount ?? 0),
				upstreamErrorsCount: Number(r.upstreamErrorsCount ?? 0),
				cachedCount: Number(r.cachedCount ?? 0),
				avgTimeToFirstToken: r.avgTimeToFirstToken,
				throughput: r.throughput,
				providerCount: Number(r.providerCount ?? 0),
				totalTokens: Number(r.totalTokens ?? 0),
				totalCost: Number(r.totalCost ?? 0),
				...toTokenBreakdown(r),
				updatedAt: r.updatedAt.toISOString(),
			})),
			total,
			limit,
			offset,
			totalRequests: Number(totalsResult?.totalRequests ?? 0),
			totalTokens: totalTokensAgg,
			totalCost: totalCostAgg,
			...toTokenBreakdown(totalsResult),
		});
	}

	const providerCountSub = db
		.select({
			modelId: tables.modelProviderMapping.modelId,
			count: sql<number>`COUNT(*)`.as("provider_count"),
		})
		.from(tables.modelProviderMapping)
		.groupBy(tables.modelProviderMapping.modelId)
		.as("provider_count_sub");

	const rowsWhereClause = and(
		whereClause,
		catalogFilterClause(query, {
			status: tables.model.status,
			logsCount: tables.model.logsCount,
			clientErrorsCount: tables.model.clientErrorsCount,
			gatewayErrorsCount: tables.model.gatewayErrorsCount,
			upstreamErrorsCount: tables.model.upstreamErrorsCount,
			cost: sql`0`,
			inputTokens: sql`0`,
			cachedTokens: sql`0`,
			outputTokens: sql`0`,
		}),
	);

	const [[countResult], [totalsResult]] = await Promise.all([
		db
			.select({ count: sql<number>`COUNT(*)`.as("count") })
			.from(tables.model)
			.where(rowsWhereClause),
		db
			.select({
				totalRequests:
					sql<number>`COALESCE(SUM(${tables.model.logsCount}), 0)`.as(
						"totalRequests",
					),
			})
			.from(tables.model)
			.where(whereClause),
	]);

	const total = Number(countResult?.count ?? 0);

	const orderFn = sortOrderVal === "asc" ? asc : desc;

	const sortColumnMap = {
		name: tables.model.name,
		family: tables.model.family,
		status: tables.model.status,
		free: tables.model.free,
		logsCount: tables.model.logsCount,
		totalCost: sql`0`,
		errorsCount: sql`GREATEST(${tables.model.errorsCount} - ${tables.model.clientErrorsCount}, 0)`,
		clientErrorsCount: tables.model.clientErrorsCount,
		gatewayErrorsCount: tables.model.gatewayErrorsCount,
		upstreamErrorsCount: tables.model.upstreamErrorsCount,
		cachedCount: tables.model.cachedCount,
		avgTimeToFirstToken: sql`COALESCE(${tables.model.avgTimeToFirstReasoningToken}, ${tables.model.avgTimeToFirstToken})`,
		throughput: sql`0`,
		providerCount: sql`COALESCE(${providerCountSub.count}, 0)`,
		updatedAt: tables.model.updatedAt,
	} as const;

	const sortColumn = sortColumnMap[sortBy];

	const rows = await db
		.select({
			id: tables.model.id,
			name: tables.model.name,
			family: tables.model.family,
			free: tables.model.free,
			stability: tables.model.stability,
			status: tables.model.status,
			logsCount: tables.model.logsCount,
			errorsCount: tables.model.errorsCount,
			clientErrorsCount: tables.model.clientErrorsCount,
			gatewayErrorsCount: tables.model.gatewayErrorsCount,
			upstreamErrorsCount: tables.model.upstreamErrorsCount,
			cachedCount: tables.model.cachedCount,
			avgTimeToFirstToken: sql<
				number | null
			>`COALESCE(${tables.model.avgTimeToFirstReasoningToken}, ${tables.model.avgTimeToFirstToken})`.as(
				"avgTimeToFirstToken",
			),
			providerCount: sql<number>`COALESCE(${providerCountSub.count}, 0)`.as(
				"providerCount",
			),
			updatedAt: tables.model.updatedAt,
		})
		.from(tables.model)
		.leftJoin(providerCountSub, eq(tables.model.id, providerCountSub.modelId))
		.where(rowsWhereClause)
		.orderBy(orderFn(sortColumn), asc(tables.model.id))
		.limit(limit)
		.offset(offset);

	return c.json({
		models: rows.map((r) => ({
			id: r.id,
			name: r.name,
			family: r.family,
			free: r.free,
			stability: r.stability,
			status: r.status,
			logsCount: r.logsCount,
			errorsCount: r.errorsCount,
			clientErrorsCount: r.clientErrorsCount,
			gatewayErrorsCount: r.gatewayErrorsCount,
			upstreamErrorsCount: r.upstreamErrorsCount,
			cachedCount: r.cachedCount,
			avgTimeToFirstToken: r.avgTimeToFirstToken,
			throughput: null,
			providerCount: Number(r.providerCount),
			totalTokens: 0,
			totalCost: 0,
			...EMPTY_TOKEN_BREAKDOWN,
			updatedAt: r.updatedAt.toISOString(),
		})),
		total,
		limit,
		offset,
		totalRequests: Number(totalsResult?.totalRequests ?? 0),
		totalTokens: 0,
		totalCost: 0,
		...EMPTY_TOKEN_BREAKDOWN,
	});
});

// --- Shared history helpers (used by model detail + history endpoints) ---

const historyWindowSchema = z.enum([
	"1m",
	"2m",
	"5m",
	"15m",
	"1h",
	"2h",
	"4h",
	"12h",
	"24h",
	"2d",
	"3d",
	"7d",
	"30d",
	"90d",
]);

const HISTORY_WINDOW_MINUTES: Record<string, number> = {
	"1m": 1,
	"2m": 2,
	"5m": 5,
	"15m": 15,
	"1h": 60,
	"2h": 120,
	"4h": 240,
	"12h": 720,
	"24h": 1440,
	"2d": 2880,
	"3d": 4320,
	"7d": 10080,
	"30d": 43200,
	"90d": 129600,
};

function getHistoryStartDate(window: string): Date {
	const minutes = HISTORY_WINDOW_MINUTES[window] ?? 240;
	const ms = minutes * 60 * 1000;
	return new Date(Date.now() - ms);
}

function isHourlyWindow(window: string): boolean {
	return (
		(HISTORY_WINDOW_MINUTES[window] ?? 240) > HOURLY_BUCKET_THRESHOLD_MINUTES
	);
}

// Model detail – lists providers that serve a given model (with stats)
const modelProviderStatsSchema = z.object({
	providerId: z.string(),
	providerName: z.string(),
	logsCount: z.number(),
	errorsCount: z.number(),
	cachedCount: z.number(),
	avgTimeToFirstToken: z.number().nullable(),
	...tokenBreakdownShape,
	updatedAt: z.string(),
});

const modelDetailSchema = z.object({
	model: z.object({
		id: z.string(),
		name: z.string(),
		family: z.string(),
		free: z.boolean(),
		stability: z.string(),
		status: z.string(),
		logsCount: z.number(),
		errorsCount: z.number(),
		clientErrorsCount: z.number(),
		gatewayErrorsCount: z.number(),
		upstreamErrorsCount: z.number(),
		completedCount: z.number(),
		lengthLimitCount: z.number(),
		contentFilterCount: z.number(),
		toolCallsCount: z.number(),
		canceledCount: z.number(),
		unknownFinishCount: z.number(),
		cachedCount: z.number(),
		avgTimeToFirstToken: z.number().nullable(),
		providerCount: z.number(),
		...tokenBreakdownShape,
		updatedAt: z.string(),
	}),
	providers: z.array(modelProviderStatsSchema),
});

const getModelDetail = createRoute({
	method: "get",
	path: "/models/{modelId}",
	request: {
		params: z.object({ modelId: z.string() }),
		query: z
			.object({
				window: historyWindowSchema.default("4h").optional(),
				projectId: z.string().optional(),
				mode: catalogUsageModeSchema.default("total").optional(),
			})
			.superRefine(rejectProjectScopedCatalogUsageMode),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: modelDetailSchema.openapi({}) },
			},
			description: "Model detail with per-provider stats.",
		},
	},
});

admin.openapi(getModelDetail, async (c) => {
	const { modelId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "4h";
	const projectId = query.projectId;
	const mode = query.mode ?? "total";
	const startDate = getHistoryStartDate(window);

	const model = await db.query.model.findFirst({
		where: { id: { eq: modelId } },
	});

	if (!model) {
		throw new HTTPException(404, { message: "Model not found" });
	}

	// Project-scoped: use projectHourlyModelStats for provider breakdown
	if (projectId) {
		const hourStartDate = new Date(startDate);
		hourStartDate.setMinutes(0, 0, 0);
		const statsRows = await db
			.select({
				usedProvider: projectHourlyModelStats.usedProvider,
				logsCount: sql<number>`SUM(${projectHourlyModelStats.requestCount})`.as(
					"logs_count",
				),
				errorsCount: sql<number>`SUM(${projectHourlyModelStats.errorCount})`.as(
					"errors_count",
				),
				clientErrorsCount:
					sql<number>`SUM(${projectHourlyModelStats.clientErrorCount})`.as(
						"client_errors_count",
					),
				gatewayErrorsCount:
					sql<number>`SUM(${projectHourlyModelStats.gatewayErrorCount})`.as(
						"gateway_errors_count",
					),
				upstreamErrorsCount:
					sql<number>`SUM(${projectHourlyModelStats.upstreamErrorCount})`.as(
						"upstream_errors_count",
					),
				completedCount:
					sql<number>`SUM(${projectHourlyModelStats.completedCount})`.as(
						"completed_count",
					),
				lengthLimitCount:
					sql<number>`SUM(${projectHourlyModelStats.lengthLimitCount})`.as(
						"length_limit_count",
					),
				contentFilterCount:
					sql<number>`SUM(${projectHourlyModelStats.contentFilterCount})`.as(
						"content_filter_count",
					),
				toolCallsCount:
					sql<number>`SUM(${projectHourlyModelStats.toolCallsCount})`.as(
						"tool_calls_count",
					),
				canceledCount:
					sql<number>`SUM(${projectHourlyModelStats.canceledCount})`.as(
						"canceled_count",
					),
				unknownFinishCount:
					sql<number>`SUM(${projectHourlyModelStats.unknownFinishCount})`.as(
						"unknown_finish_count",
					),
				cachedCount: sql<number>`SUM(${projectHourlyModelStats.cacheCount})`.as(
					"cached_count",
				),
				inputTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.inputTokens} AS NUMERIC))`.as(
						"input_tokens",
					),
				cachedTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.cachedTokens} AS NUMERIC))`.as(
						"cached_tokens",
					),
				cacheWriteTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.cacheWriteTokens} AS NUMERIC))`.as(
						"cache_write_tokens",
					),
				outputTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.outputTokens} AS NUMERIC))`.as(
						"output_tokens",
					),
				inputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.inputCost} as double precision))`.as(
						"input_cost",
					),
				cachedInputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.cachedInputCost} as double precision))`.as(
						"cached_input_cost",
					),
				cacheWriteInputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.cacheWriteInputCost} as double precision))`.as(
						"cache_write_input_cost",
					),
				outputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.outputCost} as double precision))`.as(
						"output_cost",
					),
			})
			.from(projectHourlyModelStats)
			.where(
				and(
					eq(projectHourlyModelStats.projectId, projectId),
					eq(projectHourlyModelStats.usedModel, modelId),
					gte(projectHourlyModelStats.hourTimestamp, hourStartDate),
				),
			)
			.groupBy(projectHourlyModelStats.usedProvider);

		const providerIds = statsRows.map((r) => r.usedProvider);
		const providerRows =
			providerIds.length > 0
				? await db.query.provider.findMany({
						where: { id: { in: providerIds } },
						columns: { id: true, name: true },
					})
				: [];
		const providerNameMap = new Map(providerRows.map((p) => [p.id, p.name]));

		const totalLogs = statsRows.reduce((s, r) => s + Number(r.logsCount), 0);
		const totalErrors = statsRows.reduce(
			(s, r) => s + Number(r.errorsCount),
			0,
		);
		const totalClientErrors = statsRows.reduce(
			(s, r) => s + Number(r.clientErrorsCount),
			0,
		);
		const totalGatewayErrors = statsRows.reduce(
			(s, r) => s + Number(r.gatewayErrorsCount),
			0,
		);
		const totalUpstreamErrors = statsRows.reduce(
			(s, r) => s + Number(r.upstreamErrorsCount),
			0,
		);
		const totalCompleted = statsRows.reduce(
			(s, r) => s + Number(r.completedCount),
			0,
		);
		const totalLengthLimit = statsRows.reduce(
			(s, r) => s + Number(r.lengthLimitCount),
			0,
		);
		const totalContentFilter = statsRows.reduce(
			(s, r) => s + Number(r.contentFilterCount),
			0,
		);
		const totalToolCalls = statsRows.reduce(
			(s, r) => s + Number(r.toolCallsCount),
			0,
		);
		const totalCanceled = statsRows.reduce(
			(s, r) => s + Number(r.canceledCount),
			0,
		);
		const totalUnknownFinish = statsRows.reduce(
			(s, r) => s + Number(r.unknownFinishCount),
			0,
		);
		const totalCached = statsRows.reduce(
			(s, r) => s + Number(r.cachedCount),
			0,
		);
		const totalBreakdown = { ...EMPTY_TOKEN_BREAKDOWN };
		for (const r of statsRows) {
			addTokenBreakdown(totalBreakdown, r);
		}

		return c.json({
			model: {
				id: model.id,
				name: model.name,
				family: model.family,
				free: model.free,
				stability: model.stability,
				status: model.status,
				logsCount: totalLogs,
				errorsCount: totalErrors,
				clientErrorsCount: totalClientErrors,
				gatewayErrorsCount: totalGatewayErrors,
				upstreamErrorsCount: totalUpstreamErrors,
				completedCount: totalCompleted,
				lengthLimitCount: totalLengthLimit,
				contentFilterCount: totalContentFilter,
				toolCallsCount: totalToolCalls,
				canceledCount: totalCanceled,
				unknownFinishCount: totalUnknownFinish,
				cachedCount: totalCached,
				avgTimeToFirstToken: null,
				providerCount: statsRows.length,
				...totalBreakdown,
				updatedAt: model.updatedAt.toISOString(),
			},
			providers: statsRows.map((r) => ({
				providerId: r.usedProvider,
				providerName: providerNameMap.get(r.usedProvider) ?? r.usedProvider,
				logsCount: Number(r.logsCount),
				errorsCount: Number(r.errorsCount),
				cachedCount: Number(r.cachedCount),
				avgTimeToFirstToken: null,
				...toTokenBreakdown(r),
				updatedAt: model.updatedAt.toISOString(),
			})),
		});
	}

	// Global view. For windows longer than 24h, aggregate the hourly rollup so
	// long ranges don't scan minute rows (sums are identical either way).
	const { table: mph, bucket: mphTs } = pickMappingHistoryTable(
		isHourlyWindow(window),
	);
	const [mappings, statsRows] = await Promise.all([
		db
			.select({
				providerId: tables.modelProviderMapping.providerId,
				avgTimeToFirstToken: sql<
					number | null
				>`COALESCE(${tables.modelProviderMapping.avgTimeToFirstReasoningToken}, ${tables.modelProviderMapping.avgTimeToFirstToken})`.as(
					"avgTimeToFirstToken",
				),
				updatedAt: tables.modelProviderMapping.updatedAt,
			})
			.from(tables.modelProviderMapping)
			.where(eq(tables.modelProviderMapping.modelId, modelId)),
		db
			.select({
				providerId: mph.providerId,
				logsCount: sql<number>`COALESCE(SUM(${mph.logsCount}), 0)`.as(
					"logs_count",
				),
				errorsCount: sql<number>`COALESCE(SUM(${mph.errorsCount}), 0)`.as(
					"errors_count",
				),
				clientErrorsCount:
					sql<number>`COALESCE(SUM(${mph.clientErrorsCount}), 0)`.as(
						"client_errors_count",
					),
				gatewayErrorsCount:
					sql<number>`COALESCE(SUM(${mph.gatewayErrorsCount}), 0)`.as(
						"gateway_errors_count",
					),
				upstreamErrorsCount:
					sql<number>`COALESCE(SUM(${mph.upstreamErrorsCount}), 0)`.as(
						"upstream_errors_count",
					),
				completedCount: sql<number>`COALESCE(SUM(${mph.completedCount}), 0)`.as(
					"completed_count",
				),
				lengthLimitCount:
					sql<number>`COALESCE(SUM(${mph.lengthLimitCount}), 0)`.as(
						"length_limit_count",
					),
				contentFilterCount:
					sql<number>`COALESCE(SUM(${mph.contentFilterCount}), 0)`.as(
						"content_filter_count",
					),
				toolCallsCount: sql<number>`COALESCE(SUM(${mph.toolCallsCount}), 0)`.as(
					"tool_calls_count",
				),
				canceledCount: sql<number>`COALESCE(SUM(${mph.canceledCount}), 0)`.as(
					"canceled_count",
				),
				unknownFinishCount:
					sql<number>`COALESCE(SUM(${mph.unknownFinishCount}), 0)`.as(
						"unknown_finish_count",
					),
				cachedCount: sql<number>`COALESCE(SUM(${mph.cachedCount}), 0)`.as(
					"cached_count",
				),
				totalTtft:
					sql<number>`COALESCE(SUM(${mph.totalTimeToFirstToken}), 0)`.as(
						"total_ttft",
					),
				ttftCount:
					sql<number>`COALESCE(SUM(${mph.timeToFirstTokenCount}), 0)`.as(
						"ttft_count",
					),
				totalTtfrt:
					sql<number>`COALESCE(SUM(${mph.totalTimeToFirstReasoningToken}), 0)`.as(
						"total_ttfrt",
					),
				ttfrtCount:
					sql<number>`COALESCE(SUM(${mph.timeToFirstReasoningTokenCount}), 0)`.as(
						"ttfrt_count",
					),
				...tokenBreakdownSums(mph),
			})
			.from(mph)
			.where(
				and(
					eq(mph.modelId, modelId),
					gte(mphTs, startDate),
					mode === "total" ? undefined : eq(mph.usedMode, mode),
					countMappingHistoryOnce(mph, mphTs),
				),
			)
			.groupBy(mph.providerId),
	]);

	const providerIds = mappings.map((m) => m.providerId);
	const providerRows =
		providerIds.length > 0
			? await db.query.provider.findMany({
					where: { id: { in: providerIds } },
					columns: { id: true, name: true },
				})
			: [];

	const providerNameMap = new Map(providerRows.map((p) => [p.id, p.name]));
	const providerStatsMap = new Map(
		statsRows.map((r) => {
			const logsCount = Number(r.logsCount ?? 0);
			const cachedCount = Number(r.cachedCount ?? 0);
			// Only streamed requests record a time-to-first-token, so the average
			// divides by the sample count, not the request count. Reasoning-token
			// samples take precedence so thinking mappings aren't measured on
			// their (much later) first content token.
			const { total: totalTtft, count: ttftCount } = effectiveTtftTotals({
				totalTimeToFirstToken: Number(r.totalTtft ?? 0),
				timeToFirstTokenCount: Number(r.ttftCount ?? 0),
				totalTimeToFirstReasoningToken: Number(r.totalTtfrt ?? 0),
				timeToFirstReasoningTokenCount: Number(r.ttfrtCount ?? 0),
			});
			return [
				r.providerId,
				{
					logsCount,
					errorsCount: Number(r.errorsCount ?? 0),
					cachedCount,
					avgTtft: ttftCount > 0 ? totalTtft / ttftCount : null,
					breakdown: toTokenBreakdown(r),
				},
			];
		}),
	);

	const providerStats = mappings.map((m) => {
		const stats = providerStatsMap.get(m.providerId);
		return {
			providerId: m.providerId,
			providerName: providerNameMap.get(m.providerId) ?? m.providerId,
			logsCount: stats?.logsCount ?? 0,
			errorsCount: stats?.errorsCount ?? 0,
			cachedCount: stats?.cachedCount ?? 0,
			avgTimeToFirstToken:
				stats?.avgTtft ?? (mode === "total" ? m.avgTimeToFirstToken : null),
			...(stats?.breakdown ?? EMPTY_TOKEN_BREAKDOWN),
			updatedAt: m.updatedAt.toISOString(),
		};
	});

	const agg = statsRows.reduce(
		(acc, r) => {
			acc.logsCount += Number(r.logsCount ?? 0);
			acc.errorsCount += Number(r.errorsCount ?? 0);
			acc.clientErrorsCount += Number(r.clientErrorsCount ?? 0);
			acc.gatewayErrorsCount += Number(r.gatewayErrorsCount ?? 0);
			acc.upstreamErrorsCount += Number(r.upstreamErrorsCount ?? 0);
			acc.completedCount += Number(r.completedCount ?? 0);
			acc.lengthLimitCount += Number(r.lengthLimitCount ?? 0);
			acc.contentFilterCount += Number(r.contentFilterCount ?? 0);
			acc.toolCallsCount += Number(r.toolCallsCount ?? 0);
			acc.canceledCount += Number(r.canceledCount ?? 0);
			acc.unknownFinishCount += Number(r.unknownFinishCount ?? 0);
			acc.cachedCount += Number(r.cachedCount ?? 0);
			acc.totalTtft += Number(r.totalTtft ?? 0);
			acc.ttftCount += Number(r.ttftCount ?? 0);
			acc.totalTtfrt += Number(r.totalTtfrt ?? 0);
			acc.ttfrtCount += Number(r.ttfrtCount ?? 0);
			addTokenBreakdown(acc.breakdown, r);
			return acc;
		},
		{
			logsCount: 0,
			errorsCount: 0,
			clientErrorsCount: 0,
			gatewayErrorsCount: 0,
			upstreamErrorsCount: 0,
			completedCount: 0,
			lengthLimitCount: 0,
			contentFilterCount: 0,
			toolCallsCount: 0,
			canceledCount: 0,
			unknownFinishCount: 0,
			cachedCount: 0,
			totalTtft: 0,
			ttftCount: 0,
			totalTtfrt: 0,
			ttfrtCount: 0,
			breakdown: { ...EMPTY_TOKEN_BREAKDOWN },
		},
	);
	// The lifetime fallback counters blend every mode, so a narrowed view
	// reports the window's sums only.
	const hasWindowData = mode !== "total" || agg.logsCount > 0;
	const { total: aggEffectiveTtft, count: aggEffectiveTtftCount } =
		effectiveTtftTotals({
			totalTimeToFirstToken: agg.totalTtft,
			timeToFirstTokenCount: agg.ttftCount,
			totalTimeToFirstReasoningToken: agg.totalTtfrt,
			timeToFirstReasoningTokenCount: agg.ttfrtCount,
		});
	const aggAvgTtft =
		aggEffectiveTtftCount > 0 ? aggEffectiveTtft / aggEffectiveTtftCount : null;

	return c.json({
		model: {
			id: model.id,
			name: model.name,
			family: model.family,
			free: model.free,
			stability: model.stability,
			status: model.status,
			logsCount: hasWindowData ? agg.logsCount : model.logsCount,
			errorsCount: hasWindowData ? agg.errorsCount : model.errorsCount,
			clientErrorsCount: hasWindowData
				? agg.clientErrorsCount
				: model.clientErrorsCount,
			gatewayErrorsCount: hasWindowData
				? agg.gatewayErrorsCount
				: model.gatewayErrorsCount,
			upstreamErrorsCount: hasWindowData
				? agg.upstreamErrorsCount
				: model.upstreamErrorsCount,
			completedCount: agg.completedCount,
			lengthLimitCount: agg.lengthLimitCount,
			contentFilterCount: agg.contentFilterCount,
			toolCallsCount: agg.toolCallsCount,
			canceledCount: agg.canceledCount,
			unknownFinishCount: agg.unknownFinishCount,
			cachedCount: hasWindowData ? agg.cachedCount : model.cachedCount,
			avgTimeToFirstToken:
				aggAvgTtft ??
				(mode === "total"
					? (model.avgTimeToFirstReasoningToken ?? model.avgTimeToFirstToken)
					: null),
			providerCount: providerStats.length,
			...agg.breakdown,
			updatedAt: model.updatedAt.toISOString(),
		},
		providers: providerStats,
	});
});

// Gift credits to organization
const giftCreditsRoute = createRoute({
	method: "post",
	path: "/organizations/{orgId}/gift-credits",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						creditAmount: z
							.number()
							.min(0.01, "Credit amount must be positive"),
						comment: z.string().optional(),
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
						message: z.string(),
						credits: z.string(),
					}),
				},
			},
			description: "Credits gifted successfully.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
	},
});

admin.openapi(giftCreditsRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { creditAmount, comment } = c.req.valid("json");

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org || org.status === "deleted") {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const description = comment
		? `Credits gifted by Administrator: ${comment}`
		: "Credits gifted by Administrator";

	const { transactionId, updatedCredits } = await db.transaction(async (tx) => {
		const [txn] = await tx
			.insert(tables.transaction)
			.values({
				organizationId: orgId,
				type: "credit_gift",
				creditAmount: creditAmount.toString(),
				currency: "USD",
				status: "completed",
				description,
			})
			.returning({ id: tables.transaction.id });

		const [updatedOrg] = await tx
			.update(tables.organization)
			.set({
				credits: sql`${tables.organization.credits} + ${creditAmount}`,
			})
			.where(eq(tables.organization.id, orgId))
			.returning({ credits: tables.organization.credits });

		return {
			transactionId: txn.id,
			updatedCredits: String(updatedOrg.credits),
		};
	});

	void publishCreditChanges([orgId]);
	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "credits.gift",
		resourceType: "organization",
		resourceId: orgId,
		metadata: {
			creditAmount,
			comment,
			transactionId,
		},
	});

	return c.json({
		message: "Credits gifted successfully",
		credits: updatedCredits,
	});
});

// Manually credit an organization for a payment received outside Stripe
const manualPaymentMethods = ["wire", "crypto", "paypal", "other"] as const;

const manualCreditsRoute = createRoute({
	method: "post",
	path: "/organizations/{orgId}/manual-credits",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						creditAmount: z
							.number()
							.min(0.01, "Credit amount must be positive"),
						paymentMethod: z.enum(manualPaymentMethods),
						// Identifier for the payment on its own channel: a bank wire
						// reference, an on-chain tx hash, a PayPal transaction id.
						externalReference: z.string().trim().max(255).optional(),
						comment: z.string().optional(),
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
						message: z.string(),
						credits: z.string(),
					}),
				},
			},
			description: "Credits added successfully.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
	},
});

admin.openapi(manualCreditsRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { creditAmount, paymentMethod, externalReference, comment } =
		c.req.valid("json");

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org || org.status === "deleted") {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const description = comment
		? `Manual payment (${paymentMethod}) credited by Administrator: ${comment}`
		: `Manual payment (${paymentMethod}) credited by Administrator`;

	const { txn, updatedCredits } = await db.transaction(async (tx) => {
		const [txn] = await tx
			.insert(tables.transaction)
			.values({
				organizationId: orgId,
				type: "credit_manual_payment",
				// The money was actually received, so `amount` (gross payment) and
				// `creditAmount` (credits granted) are the same figure: there are no
				// Stripe fees to net out on an off-Stripe channel.
				amount: creditAmount.toString(),
				creditAmount: creditAmount.toString(),
				currency: "USD",
				status: "completed",
				description,
				paymentMethod,
				externalReference: externalReference || null,
			})
			.returning();

		const [updatedOrg] = await tx
			.update(tables.organization)
			.set({
				credits: sql`${tables.organization.credits} + ${creditAmount}`,
			})
			.where(eq(tables.organization.id, orgId))
			.returning({ credits: tables.organization.credits });

		await resetLowBalanceBaseline(tx, orgId, creditAmount.toString());

		return {
			txn,
			updatedCredits: String(updatedOrg.credits),
		};
	});
	const transactionId = txn.id;

	void publishCreditChanges([orgId]);
	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "credits.manual_payment",
		resourceType: "organization",
		resourceId: orgId,
		metadata: {
			creditAmount,
			paymentMethod,
			externalReference,
			comment,
			transactionId,
		},
	});

	// Emailed once, when the payment is booked; the same document stays
	// downloadable from the organization's transactions.
	try {
		const billingDetails = await resolveInvoiceBillingDetails(org);
		await generateAndEmailInvoice(
			buildInvoiceDataForTransaction(txn, {
				id: org.id,
				name: org.name,
				...billingDetails,
			}),
		);
	} catch (error) {
		logger.error("Invoice email failed (manual payment); credits were added", {
			organizationId: org.id,
			error: errorClass(error),
		});
	}

	return c.json({
		message: "Credits added successfully",
		credits: updatedCredits,
	});
});

const enterprisePaymentMethods = ["wire", "crypto", "other"] as const;

const enterpriseTransactionDateSchema = z.string().refine((value) => {
	const date = new Date(`${value}T00:00:00.000Z`);
	return (
		!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
	);
}, "Invalid transaction date");

const enterpriseDealBodySchema = z.object({
	amount: z.number().min(0.01, "Deal amount must be positive"),
	paymentMethod: z.enum(enterprisePaymentMethods),
	transactionDate: enterpriseTransactionDateSchema.optional(),
	externalReference: z.string().trim().max(255).optional(),
	comment: z.string().trim().max(2000).optional(),
});

// `card` deals are recorded by the Stripe invoice webhook, never by hand, but
// editing one (e.g. fixing its comment) must be able to keep that channel.
const enterpriseDealUpdateBodySchema = enterpriseDealBodySchema.extend({
	paymentMethod: z.enum([...enterprisePaymentMethods, "card"]),
});

function parseEnterpriseTransactionDate(transactionDate?: string) {
	return transactionDate
		? new Date(`${transactionDate}T00:00:00.000Z`)
		: undefined;
}

const createEnterpriseDealRoute = createRoute({
	method: "post",
	path: "/organizations/{orgId}/enterprise-deals",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: enterpriseDealBodySchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						transactionId: z.string(),
					}),
				},
			},
			description: "Enterprise deal recorded successfully.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

admin.openapi(createEnterpriseDealRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { amount, paymentMethod, transactionDate, externalReference, comment } =
		c.req.valid("json");

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org || org.status === "deleted") {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const [deal] = await db
		.insert(tables.transaction)
		.values({
			organizationId: orgId,
			type: "enterprise_license_fee",
			createdAt: parseEnterpriseTransactionDate(transactionDate),
			amount: amount.toString(),
			creditAmount: null,
			currency: "USD",
			status: "completed",
			description: comment || null,
			paymentMethod,
			externalReference: externalReference || null,
		})
		.returning({ id: tables.transaction.id });

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "enterprise_license_fee.create",
		resourceType: "transaction",
		resourceId: deal.id,
		metadata: {
			amount,
			paymentMethod,
			transactionDate,
			externalReference,
			comment,
		},
	});

	return c.json({
		message: "Enterprise deal recorded successfully",
		transactionId: deal.id,
	});
});

const updateEnterpriseDealRoute = createRoute({
	method: "patch",
	path: "/organizations/{orgId}/enterprise-deals/{transactionId}",
	request: {
		params: z.object({
			orgId: z.string(),
			transactionId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: enterpriseDealUpdateBodySchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Enterprise deal updated successfully.",
		},
		404: {
			description: "Enterprise deal not found.",
		},
	},
});

admin.openapi(updateEnterpriseDealRoute, async (c) => {
	const user = c.get("user");
	const { orgId, transactionId } = c.req.valid("param");
	const { amount, paymentMethod, transactionDate, externalReference, comment } =
		c.req.valid("json");
	const createdAt = parseEnterpriseTransactionDate(transactionDate);

	// Only a deal the Stripe webhook booked as `card` may stay `card`; a manual
	// deal cannot be relabelled as a Stripe card payment.
	if (paymentMethod === "card") {
		const existing = await db.query.transaction.findFirst({
			where: {
				id: { eq: transactionId },
				organizationId: { eq: orgId },
				type: { eq: "enterprise_license_fee" },
			},
			columns: { paymentMethod: true },
		});
		if (existing && existing.paymentMethod !== "card") {
			throw new HTTPException(400, {
				message: "Only Stripe-paid enterprise deals can use the card method",
			});
		}
	}

	const [updatedDeal] = await db
		.update(tables.transaction)
		.set({
			...(createdAt ? { createdAt } : {}),
			amount: amount.toString(),
			creditAmount: null,
			description: comment || null,
			paymentMethod,
			externalReference: externalReference || null,
		})
		.where(
			and(
				eq(tables.transaction.id, transactionId),
				eq(tables.transaction.organizationId, orgId),
				eq(tables.transaction.type, "enterprise_license_fee"),
			),
		)
		.returning({ id: tables.transaction.id });

	if (!updatedDeal) {
		throw new HTTPException(404, {
			message: "Enterprise deal not found",
		});
	}

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "enterprise_license_fee.update",
		resourceType: "transaction",
		resourceId: updatedDeal.id,
		metadata: {
			amount,
			paymentMethod,
			transactionDate,
			externalReference,
			comment,
		},
	});

	return c.json({ message: "Enterprise deal updated successfully" });
});

// Configure the referral signup bonus for an organization
const updateReferralBonusRoute = createRoute({
	method: "patch",
	path: "/organizations/{orgId}/referral-bonus",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						enabled: z.boolean(),
						percent: z.number().min(0).max(1000),
						// Waives the minimum paid top-ups for referring others. Omit to
						// keep the current value.
						unlocked: z.boolean().optional(),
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
						message: z.string(),
						referralBonusEnabled: z.boolean(),
						referralBonusPercent: z.number(),
						referralUnlocked: z.boolean(),
					}),
				},
			},
			description: "Referral bonus updated successfully.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
	},
});

admin.openapi(updateReferralBonusRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { enabled, percent, unlocked } = c.req.valid("json");

	// The unlock transition is audited from the locked row, so a concurrent
	// save cannot make the recorded "from" value stale.
	const { previousUnlocked, referralUnlocked } = await db.transaction(
		async (tx) => {
			const [org] = await tx
				.select({
					status: tables.organization.status,
					referralUnlocked: tables.organization.referralUnlocked,
				})
				.from(tables.organization)
				.where(eq(tables.organization.id, orgId))
				.for("update")
				.$withCache(false);

			if (!org || org.status === "deleted") {
				throw new HTTPException(404, {
					message: "Organization not found",
				});
			}

			const [updated] = await tx
				.update(tables.organization)
				.set({
					referralBonusEnabled: enabled,
					referralBonusPercent: percent.toString(),
					// Omitted means unchanged: never write the flag back.
					...(unlocked !== undefined && { referralUnlocked: unlocked }),
				})
				.where(eq(tables.organization.id, orgId))
				.returning({ referralUnlocked: tables.organization.referralUnlocked });

			return {
				previousUnlocked: org.referralUnlocked,
				referralUnlocked: updated.referralUnlocked,
			};
		},
	);

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "referral_bonus.update",
		resourceType: "organization",
		resourceId: orgId,
		metadata: {
			enabled,
			percent,
			...(referralUnlocked !== previousUnlocked && {
				referralUnlocked: { from: previousUnlocked, to: referralUnlocked },
			}),
		},
	});

	return c.json({
		message: "Referral bonus updated successfully",
		referralBonusEnabled: enabled,
		referralBonusPercent: percent,
		referralUnlocked,
	});
});

const updateDataStreamsRoute = createRoute({
	method: "patch",
	path: "/organizations/{orgId}/data-streams",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						dataStreamsEnabled: z.boolean(),
						requestLogExportEnabled: z.boolean(),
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
						message: z.string(),
						dataStreamsEnabled: z.boolean(),
						requestLogExportEnabled: z.boolean(),
					}),
				},
			},
			description: "Data stream access updated successfully.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
	},
});

// Data streams are opened per organization after a conversation with the
// customer; request-log export is a separate switch because it reads the
// request log table on a schedule. Disabling either stops the worker at once.
admin.openapi(updateDataStreamsRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { dataStreamsEnabled, requestLogExportEnabled } = c.req.valid("json");

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org || org.status === "deleted") {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	await db
		.update(tables.organization)
		.set({
			dataStreamsEnabled,
			requestLogExportEnabled: dataStreamsEnabled && requestLogExportEnabled,
		})
		.where(eq(tables.organization.id, orgId));

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "data_stream.settings_update",
		resourceType: "organization",
		resourceId: orgId,
		metadata: {
			changes: {
				dataStreamsEnabled: {
					old: org.dataStreamsEnabled,
					new: dataStreamsEnabled,
				},
				requestLogExportEnabled: {
					old: org.requestLogExportEnabled,
					new: dataStreamsEnabled && requestLogExportEnabled,
				},
			},
		},
	});

	return c.json({
		message: "Data stream access updated successfully",
		dataStreamsEnabled,
		requestLogExportEnabled: dataStreamsEnabled && requestLogExportEnabled,
	});
});

/**
 * Plan term dates are entered as plain calendar days (YYYY-MM-DD) because an
 * enterprise contract renews on a date, not at a wall-clock instant. They are
 * stored as the UTC midnight of that day, which is also the boundary the
 * shared `getPlanTerm` countdown counts against.
 */
const planTermDateSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a YYYY-MM-DD date")
	// `new Date("2027-02-31")` silently rolls over to March 3 rather than
	// failing, so the parsed date has to round-trip back to the input before a
	// typo can be accepted as a contract date.
	.refine(
		(value) => {
			const parsed = new Date(value);
			return (
				!Number.isNaN(parsed.getTime()) &&
				parsed.toISOString().slice(0, 10) === value
			);
		},
		{ message: "Not a valid calendar date" },
	)
	.nullable();

// Manage an organization's plan tier, plan term, seat-limit and API-key-limit overrides
const manageOrganizationRoute = createRoute({
	method: "patch",
	path: "/organizations/{orgId}/manage",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						name: z.string().trim().min(1).max(255),
						plan: z.enum(["free", "pro", "enterprise"]),
						// Null clears the override and reverts to the plan default.
						seats: z.number().int().min(0).max(100000).nullable(),
						// Null clears the override and reverts to the plan default.
						apiKeyLimit: z.number().int().min(0).max(100000).nullable(),
						// Null clears the override and reverts to the plan default.
						projectLimit: z.number().int().min(0).max(100000).nullable(),
						// Trust-tier pin (0-4); takes precedence over the computed
						// age/spend ladder. Null reverts to the automatic ladder;
						// omitted leaves the current value unchanged.
						trustTierOverride: z
							.number()
							.int()
							.min(0)
							.max(4)
							.nullable()
							.optional(),
						// Content filter tier pin (0-4). Null follows the trust tier;
						// omitted leaves the current value unchanged.
						contentFilterTierOverride: z
							.number()
							.int()
							.min(0)
							.max(4)
							.nullable()
							.optional(),
						// Omitted leaves the current value unchanged.
						contentFilterLogOnly: z.boolean().optional(),
						// Omitted leaves the current value unchanged.
						contentFilterExempt: z.boolean().optional(),
						// Null clears the plan term (open-ended plan).
						planExpiresAt: planTermDateSchema,
						planStartedAt: planTermDateSchema,
						// Enterprise trial window. `isTrialActive` false leaves the dates
						// on the record as history but stops the trial counting down.
						isTrialActive: z.boolean(),
						trialStartDate: planTermDateSchema,
						trialEndDate: planTermDateSchema,
						// Enterprise features granted on the hosted service. Omitted leaves
						// them unchanged; promoting to enterprise without a list grants every
						// current feature.
						enterpriseFeatures: z.array(z.enum(ENTERPRISE_FEATURES)).optional(),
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
						message: z.string(),
						name: z.string(),
						plan: z.string(),
						seats: z.number().int().nullable(),
						apiKeyLimit: z.number().int().nullable(),
						projectLimit: z.number().int().nullable(),
						trustTierOverride: z.number().int().nullable(),
						contentFilterTierOverride: z.number().int().nullable(),
						contentFilterLogOnly: z.boolean(),
						contentFilterExempt: z.boolean(),
						planExpiresAt: z.string().nullable(),
						planStartedAt: z.string().nullable(),
						isTrialActive: z.boolean(),
						trialStartDate: z.string().nullable(),
						trialEndDate: z.string().nullable(),
						enterpriseFeatures: z.array(z.string()).nullable(),
					}),
				},
			},
			description: "Organization updated successfully.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
	},
});

admin.openapi(manageOrganizationRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const {
		name,
		plan,
		seats,
		apiKeyLimit,
		projectLimit,
		trustTierOverride,
		contentFilterTierOverride,
		contentFilterLogOnly,
		contentFilterExempt,
		planExpiresAt,
		planStartedAt,
		isTrialActive,
		trialStartDate,
		trialEndDate,
		enterpriseFeatures,
	} = c.req.valid("json");

	const org = await db.query.organization.findFirst({
		where: {
			id: { eq: orgId },
		},
	});

	if (!org || org.status === "deleted") {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	const expiresAt = planExpiresAt ? new Date(planExpiresAt) : null;
	const startedAt = planStartedAt ? new Date(planStartedAt) : null;
	const trialStartsAt = trialStartDate ? new Date(trialStartDate) : null;
	const trialEndsAt = trialEndDate ? new Date(trialEndDate) : null;

	// A start date with no expiry is not a term: no surface renders one, and an
	// open-ended plan is expressed by leaving both dates empty. The reverse is
	// deliberately allowed — Stripe writes `planExpiresAt` on its own as a legacy
	// Pro renewal date, so organizations carrying one must stay manageable.
	if (startedAt && !expiresAt) {
		throw new HTTPException(400, {
			message: "A plan start date needs a plan expiry date",
		});
	}

	if (expiresAt && startedAt && startedAt.getTime() >= expiresAt.getTime()) {
		throw new HTTPException(400, {
			message: "Plan start date must be before the plan expiry date",
		});
	}

	if (
		trialStartsAt &&
		trialEndsAt &&
		trialStartsAt.getTime() >= trialEndsAt.getTime()
	) {
		throw new HTTPException(400, {
			message: "Trial start date must be before the trial end date",
		});
	}

	// A trial that is "active" with no end date would count down forever.
	if (isTrialActive && !trialEndsAt) {
		throw new HTTPException(400, {
			message: "An active trial needs a trial end date",
		});
	}

	let nextEnterpriseFeatures: string[] | undefined;
	// Locks the row and returns it as this save found it, so the audit diff stays
	// exact when two admins save the same organization at once.
	const updateOrganization = async (
		tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	): Promise<typeof tables.organization.$inferSelect> => {
		const [locked] = await tx
			.select()
			.from(tables.organization)
			.where(eq(tables.organization.id, orgId))
			.for("update");
		// Promotion without a list grants every current feature; decided on the
		// locked row so a concurrent promotion's list is kept.
		nextEnterpriseFeatures =
			enterpriseFeatures !== undefined
				? normalizeEnterpriseFeatures(enterpriseFeatures)
				: plan === "enterprise" && (locked ?? org).plan !== "enterprise"
					? [...ENTERPRISE_FEATURES]
					: undefined;
		await tx
			.update(tables.organization)
			.set({
				name,
				plan,
				seats,
				apiKeyLimit,
				projectLimit,
				// undefined = leave unchanged (drizzle skips undefined set fields).
				trustTierOverride,
				contentFilterTierOverride,
				contentFilterLogOnly,
				contentFilterExempt,
				planExpiresAt: expiresAt,
				planStartedAt: startedAt,
				isTrialActive,
				trialStartDate: trialStartsAt,
				trialEndDate: trialEndsAt,
				enterpriseFeatures: nextEnterpriseFeatures,
			})
			.where(eq(tables.organization.id, orgId));
		return locked ?? org;
	};

	let previous: typeof tables.organization.$inferSelect;
	try {
		previous =
			plan === "enterprise" && org.plan !== "enterprise"
				? await withEnterpriseSeatsForPromotion(orgId, updateOrganization)
				: await db.transaction(updateOrganization);
	} catch (error) {
		if (error instanceof EnterpriseSeatLimitError) {
			throw new HTTPException(409, { message: error.message });
		}
		throw error;
	}
	// The gateway caches the org row; drop it so plan and feature changes apply.
	await invalidateOrganizationsCache([orgId]);

	// Only fields that actually changed; omitted (undefined) fields are untouched.
	const changes: Record<string, { old: unknown; new: unknown }> = {};
	const recordChange = (field: string, before: unknown, after: unknown) => {
		if (after !== undefined && before !== after) {
			changes[field] = { old: before, new: after };
		}
	};
	const toIso = (date: Date | null) => date?.toISOString() ?? null;
	recordChange("name", previous.name, name);
	recordChange("plan", previous.plan, plan);
	recordChange("seats", previous.seats, seats);
	recordChange("apiKeyLimit", previous.apiKeyLimit, apiKeyLimit);
	recordChange("projectLimit", previous.projectLimit, projectLimit);
	recordChange(
		"trustTierOverride",
		previous.trustTierOverride,
		trustTierOverride,
	);
	recordChange(
		"contentFilterTierOverride",
		previous.contentFilterTierOverride,
		contentFilterTierOverride,
	);
	recordChange(
		"contentFilterLogOnly",
		previous.contentFilterLogOnly,
		contentFilterLogOnly,
	);
	recordChange(
		"contentFilterExempt",
		previous.contentFilterExempt,
		contentFilterExempt,
	);
	recordChange(
		"planStartedAt",
		toIso(previous.planStartedAt),
		toIso(startedAt),
	);
	recordChange(
		"planExpiresAt",
		toIso(previous.planExpiresAt),
		toIso(expiresAt),
	);
	recordChange("isTrialActive", previous.isTrialActive, isTrialActive);
	recordChange(
		"trialStartDate",
		toIso(previous.trialStartDate),
		toIso(trialStartsAt),
	);
	recordChange(
		"trialEndDate",
		toIso(previous.trialEndDate),
		toIso(trialEndsAt),
	);
	if (
		nextEnterpriseFeatures !== undefined &&
		JSON.stringify(previous.enterpriseFeatures) !==
			JSON.stringify(nextEnterpriseFeatures)
	) {
		changes.enterpriseFeatures = {
			old: previous.enterpriseFeatures,
			new: nextEnterpriseFeatures,
		};
	}

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "organization.manage",
		resourceType: "organization",
		resourceId: orgId,
		metadata: { resourceName: name, changes },
	});

	return c.json({
		message: "Organization updated successfully",
		name,
		plan,
		seats,
		apiKeyLimit,
		projectLimit,
		trustTierOverride:
			trustTierOverride === undefined
				? org.trustTierOverride
				: trustTierOverride,
		contentFilterTierOverride:
			contentFilterTierOverride === undefined
				? org.contentFilterTierOverride
				: contentFilterTierOverride,
		contentFilterLogOnly: contentFilterLogOnly ?? org.contentFilterLogOnly,
		contentFilterExempt: contentFilterExempt ?? previous.contentFilterExempt,
		planExpiresAt: expiresAt?.toISOString() ?? null,
		planStartedAt: startedAt?.toISOString() ?? null,
		isTrialActive,
		trialStartDate: trialStartsAt?.toISOString() ?? null,
		trialEndDate: trialEndsAt?.toISOString() ?? null,
		enterpriseFeatures: nextEnterpriseFeatures ?? previous.enterpriseFeatures,
	});
});

// --- Deleting/blocking an organization requires a non-positive balance ---

/**
 * Admin deletion is a fallback for abuse handling, not an account-closure tool.
 * An organization that still holds credits is a paying customer, so wiping it
 * from the admin panel is never the right move — the balance has to be spent,
 * refunded, or zeroed deliberately first, and the account then handled manually.
 *
 * Every path that marks an organization `deleted` (status toggle, single block,
 * bulk block) funnels through this guard so no single entry point can bypass it.
 */
function assertOrganizationDeletable(org: {
	name: string;
	credits: string | null;
}): void {
	const credits = Number(org.credits ?? "0");

	// Written as `!(credits <= 0)` rather than `credits > 0` so an unparseable
	// balance (NaN) also refuses the delete: not deleting is always the safe
	// direction here.
	if (!(credits <= 0)) {
		throw new HTTPException(409, {
			message: `"${org.name}" still has a positive credit balance (${org.credits ?? "0"}). Deleting is only allowed for organizations with zero or negative credits — zero out or refund the balance first, then handle this account manually.`,
		});
	}
}

// --- Set Organization Status ---

const orgStatusSchema = z.enum(["active", "deleted"]);

const setOrganizationStatusRoute = createRoute({
	method: "patch",
	path: "/organizations/{orgId}/status",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						status: orgStatusSchema,
						// Staff only, never shown to the customer. Both are required to
						// disable; the comment is optional to re-enable.
						category: z.enum(ORGANIZATION_BLOCK_CATEGORIES).optional(),
						internalComment: z
							.string()
							.trim()
							.max(ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH)
							.optional(),
						// Re-enable only: leave members another blocked organization
						// holds deactivated instead of refusing.
						keepHeldMembers: z.boolean().optional(),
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
						message: z.string(),
						status: orgStatusSchema,
					}),
				},
			},
			description: "Organization status updated.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization still has a positive credit balance.",
		},
	},
});

admin.openapi(setOrganizationStatusRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { status, category, internalComment, keepHeldMembers } =
		c.req.valid("json");
	const details =
		status === "deleted"
			? requireBlockDetails({ category, internalComment })
			: null;

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	if (!details) {
		// Re-enabling an active organization changes nothing.
		if ((org.status ?? "active") === "active") {
			return c.json({ message: "Organization is active", status });
		}
		const outcome = await unblockOrganization(orgId, user!, {
			internalComment,
			keepHeldMembers,
		});
		return c.json({ message: describeUnblock(orgId, outcome), status });
	}

	assertOrganizationDeletable(org);
	const cancelledSubscriptionIds = await cancelOrganizationSubscriptions(org);

	await db.transaction(async (tx) => {
		await lockOrganizationBlocks(tx);
		await tx
			.update(tables.organization)
			.set({ status, ...getCancelledOrganizationPlanState() })
			.where(eq(tables.organization.id, orgId));
		await recordOrganizationBlock(tx, {
			organizationId: orgId,
			...details,
			source: "admin_disable",
			blockedByUserId: user!.id,
		});
		await deleteMemberRemovals(tx, orgId);
	});

	await invalidateOrganizationsCache([orgId]);

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "organization.delete",
		resourceType: "organization",
		resourceId: orgId,
		metadata: {
			resourceName: org.name,
			previousStatus: org.status ?? "active",
			newStatus: status,
			cancelledSubscriptionIds,
			source: "admin",
		},
	});

	return c.json({ message: "Organization disabled successfully", status });
});

// --- Block Organization (cancel subscriptions immediately + disable access) ---

const blockOrganizationRoute = createRoute({
	method: "post",
	path: "/organizations/{orgId}/block",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						// Staff only, never shown to the customer.
						category: z.enum(ORGANIZATION_BLOCK_CATEGORIES),
						internalComment: z
							.string()
							.trim()
							.min(1)
							.max(ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH),
						// Shown to the members at sign-in and in API errors. No
						// default: it has to be true for this block.
						reason: z.enum(ACCOUNT_BLOCK_REASONS),
						// Second admin confirmation: the balance the admin agreed to
						// forfeit. Blocks an organization with credits only when it
						// still matches the current balance.
						confirmForfeitCredits: z.string().trim().max(64).optional(),
					}),
				},
			},
		},
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						cancelledSubscriptionIds: z.array(z.string()),
						alsoBlockedOrganizationIds: z.array(z.string()),
						skippedOrganizationIds: z.array(z.string()),
					}),
				},
			},
			description:
				"Organization blocked, subscriptions cancelled, access disabled. Other organizations whose only members were blocked are blocked too, unless they hold credits.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Organization not found.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description:
				"Organization still has a positive credit balance and confirmForfeitCredits does not match it.",
		},
	},
});

interface BlockOrganizationOutcome {
	cancelledSubscriptionIds: string[];
	memberCount: number;
	deactivatedUserCount: number;
	/** Other organizations blocked because only blocked members belong to them. */
	alsoBlockedOrganizationIds: string[];
	/** Such organizations left active because they still hold credits. */
	skippedOrganizationIds: string[];
}

/**
 * Blocks the other organizations that only blocked members belong to. The
 * gateway gates API keys on organization status, not member status, so without
 * this a blocked account's other solo organizations keep serving requests.
 * Organizations with another member survive; ones that still hold credits are
 * skipped and reported, like a direct block (see assertOrganizationDeletable).
 */
async function blockSoleMemberOrganizations(
	blockedOrgId: string,
	memberUserIds: string[],
	adminUserId: string,
	blockReason: string | null,
	parent: OrganizationBlockDetails & { blockId: string },
): Promise<{
	alsoBlockedOrganizationIds: string[];
	skippedOrganizationIds: string[];
}> {
	const alsoBlockedOrganizationIds: string[] = [];
	const skippedOrganizationIds: string[] = [];
	if (memberUserIds.length === 0) {
		return { alsoBlockedOrganizationIds, skippedOrganizationIds };
	}

	const memberships = await db.query.userOrganization.findMany({
		where: { userId: { in: memberUserIds } },
		columns: { organizationId: true },
	});
	const candidateOrgIds = [
		...new Set(memberships.map((m) => m.organizationId)),
	].filter((id) => id !== blockedOrgId);
	if (candidateOrgIds.length === 0) {
		return { alsoBlockedOrganizationIds, skippedOrganizationIds };
	}

	const blockedMembers = new Set(memberUserIds);
	const candidateMemberships = await db.query.userOrganization.findMany({
		where: { organizationId: { in: candidateOrgIds } },
		columns: { organizationId: true, userId: true },
	});
	const sharedOrgIds = new Set(
		candidateMemberships
			.filter((m) => !blockedMembers.has(m.userId))
			.map((m) => m.organizationId),
	);
	const soleOrgIds = candidateOrgIds.filter((id) => !sharedOrgIds.has(id));
	if (soleOrgIds.length === 0) {
		return { alsoBlockedOrganizationIds, skippedOrganizationIds };
	}

	const orgs = await db.query.organization.findMany({
		where: { id: { in: soleOrgIds } },
	});

	for (const org of orgs) {
		if (org.status === "deleted") {
			continue;
		}
		if (!(Number(org.credits ?? "0") <= 0)) {
			skippedOrganizationIds.push(org.id);
			continue;
		}

		const cancelledSubscriptionIds = await cancelOrganizationSubscriptions(org);

		const blocked = await db.transaction(async (tx) => {
			await lockOrganizationBlocks(tx);
			// An admin may have lifted the block this one follows from meanwhile.
			const [parentBlock] = await tx
				.select({ id: tables.organizationBlock.id })
				.from(tables.organizationBlock)
				.where(
					and(
						eq(tables.organizationBlock.id, parent.blockId),
						isNull(tables.organizationBlock.unblockedAt),
					),
				);
			if (!parentBlock) {
				return false;
			}
			await tx
				.update(tables.organization)
				.set({
					status: "deleted",
					blockReason,
					...getCancelledOrganizationPlanState(),
				})
				.where(eq(tables.organization.id, org.id));
			await recordOrganizationBlock(tx, {
				organizationId: org.id,
				category: parent.category,
				internalComment: parent.internalComment,
				source: "member_cascade",
				customerReason: blockReason,
				blockedByUserId: adminUserId,
				parentBlockId: parent.blockId,
			});
			await deleteMemberRemovals(tx, org.id);
			return true;
		});
		if (!blocked) {
			break;
		}

		await invalidateOrganizationsCache([org.id]);

		await logAuditEvent({
			organizationId: org.id,
			userId: adminUserId,
			action: "organization.block",
			resourceType: "organization",
			resourceId: org.id,
			metadata: {
				resourceName: org.name,
				previousStatus: org.status ?? "active",
				blockReason,
				cancelledSubscriptionIds,
				blockedWithOrganizationId: blockedOrgId,
				source: "admin",
			},
		});

		alsoBlockedOrganizationIds.push(org.id);
	}

	if (skippedOrganizationIds.length > 0) {
		logger.warn(
			`Block of organization ${blockedOrgId} left organizations with credits active: ${skippedOrganizationIds.join(", ")}`,
		);
	}

	return { alsoBlockedOrganizationIds, skippedOrganizationIds };
}

/**
 * Blocks a single organization: cancels its Stripe subscriptions, marks it
 * deleted, deactivates every member, records the block with its internal
 * category and comment, and writes the audit entry. Shared by the single-org
 * and bulk block endpoints so both paths always apply the exact same effects.
 */
async function blockOrganizationById(
	orgId: string,
	adminUserId: string,
	block: {
		category?: string;
		internalComment?: string;
		reason: AccountBlockReason;
		source: "admin" | "admin_bulk";
	},
	{ confirmForfeitCredits }: { confirmForfeitCredits?: string } = {},
): Promise<BlockOrganizationOutcome> {
	// Before any Stripe call: a block without its internal note is refused.
	const details = requireBlockDetails(block);
	const blockReason = block.reason;
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	// Checked before any Stripe call so a paying organization is refused without
	// its subscriptions being cancelled first. An admin who confirmed forfeiting
	// exactly the current balance blocks it anyway.
	const balance = Number(org.credits ?? "0");
	const forfeitConfirmed =
		confirmForfeitCredits !== undefined &&
		Number.isFinite(balance) &&
		Number(confirmForfeitCredits) === balance;
	if (!forfeitConfirmed) {
		if (confirmForfeitCredits !== undefined && !(balance <= 0)) {
			throw new HTTPException(409, {
				message: `"${org.name}" now holds ${org.credits ?? "0"} in credits, not the ${confirmForfeitCredits} you confirmed. Review the balance and confirm again.`,
			});
		}
		assertOrganizationDeletable(org);
	}

	// Cancel every Stripe subscription the org holds (dashboard plan, DevPass and
	// Chat plan alike) before mutating local state.
	const cancelledSubscriptionIds = await cancelOrganizationSubscriptions(org);

	const memberLinks = await db.query.userOrganization.findMany({
		where: { organizationId: { eq: orgId } },
		columns: { userId: true },
	});
	const memberUserIds = memberLinks.map((m) => m.userId);

	const { creditsAtBlock, blockId } = await db.transaction(async (tx) => {
		await lockOrganizationBlocks(tx);
		const [blocked] = await tx
			.update(tables.organization)
			.set({
				status: "deleted",
				blockReason,
				...getCancelledOrganizationPlanState(),
			})
			.where(eq(tables.organization.id, orgId))
			.returning({ credits: tables.organization.credits });

		let activeMembers: { id: string }[] = [];
		if (memberUserIds.length > 0) {
			// The members this block switches off. Those already deactivated keep
			// their reason, which ties them to the block that lists them.
			activeMembers = await tx
				.select({ id: tables.user.id })
				.from(tables.user)
				.where(
					and(
						inArray(tables.user.id, memberUserIds),
						eq(tables.user.status, "active"),
					),
				)
				.orderBy(tables.user.id)
				// Not "update": that would also hold up inserts that reference them.
				.for("no key update");
			if (activeMembers.length > 0) {
				await tx
					.update(tables.user)
					.set({ status: "deactivated", blockReason })
					.where(
						inArray(
							tables.user.id,
							activeMembers.map((member) => member.id),
						),
					);
			}

			// Sessions are the only other copy of the sign-in addresses.
			await retainSessionAddresses(tx, memberUserIds);
			await tx
				.delete(tables.session)
				.where(inArray(tables.session.userId, memberUserIds));
		}
		// Address changes lock the user before the removals, too.
		await deleteMemberRemovals(tx, orgId);

		return {
			// The balance at the moment of deletion, recorded as forfeited.
			creditsAtBlock: blocked?.credits ?? org.credits,
			blockId: await recordOrganizationBlock(tx, {
				organizationId: orgId,
				...details,
				source: block.source,
				customerReason: blockReason,
				blockedByUserId: adminUserId,
				deactivatedUserIds: activeMembers.map((member) => member.id),
			}),
		};
	});

	await invalidateOrganizationsCache([orgId]);

	await logAuditEvent({
		organizationId: orgId,
		userId: adminUserId,
		action: "organization.block",
		resourceType: "organization",
		resourceId: orgId,
		metadata: {
			resourceName: org.name,
			previousStatus: org.status ?? "active",
			blockReason,
			cancelledSubscriptionIds,
			memberCount: memberUserIds.length,
			deactivatedUserCount: memberUserIds.length,
			...(Number(creditsAtBlock ?? "0") > 0
				? { forfeitedCredits: creditsAtBlock }
				: {}),
			source: "admin",
		},
	});

	const { alsoBlockedOrganizationIds, skippedOrganizationIds } =
		await blockSoleMemberOrganizations(
			orgId,
			memberUserIds,
			adminUserId,
			blockReason,
			{ ...details, blockId },
		);

	// Last, so a slow mailing list never delays blocking the members' other
	// organizations. One at a time: Resend rate-limits a team per second.
	if (memberUserIds.length > 0) {
		const members = await db.query.user.findMany({
			where: { id: { in: memberUserIds } },
			columns: { email: true, emailVerified: true },
		});
		for (const member of members) {
			await deleteResendContact(member);
		}
	}

	return {
		cancelledSubscriptionIds,
		memberCount: memberUserIds.length,
		deactivatedUserCount: memberUserIds.length,
		alsoBlockedOrganizationIds,
		skippedOrganizationIds,
	};
}

admin.openapi(blockOrganizationRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { category, internalComment, reason, confirmForfeitCredits } =
		c.req.valid("json");

	const {
		cancelledSubscriptionIds,
		alsoBlockedOrganizationIds,
		skippedOrganizationIds,
	} = await blockOrganizationById(
		orgId,
		user!.id,
		{ category, internalComment, reason, source: "admin" },
		{ confirmForfeitCredits },
	);

	const extra = [
		alsoBlockedOrganizationIds.length > 0
			? ` Also blocked ${alsoBlockedOrganizationIds.length} other organization(s) of its members.`
			: "",
		skippedOrganizationIds.length > 0
			? ` Left ${skippedOrganizationIds.length} with credits active: ${skippedOrganizationIds.join(", ")}.`
			: "",
	].join("");

	return c.json({
		message: `Organization blocked and subscriptions cancelled.${extra}`,
		cancelledSubscriptionIds,
		alsoBlockedOrganizationIds,
		skippedOrganizationIds,
	});
});

// --- Bulk block organizations (filtered list) ---

const bulkBlockOrganizationSchema = z.object({
	id: z.string(),
	name: z.string(),
	billingEmail: z.string(),
	plan: z.string(),
	status: z.string().nullable(),
	createdAt: z.string(),
});

interface BulkBlockCandidates {
	search: string;
	matched: number;
	candidates: {
		id: string;
		name: string;
		billingEmail: string;
		plan: string;
		status: string | null;
		createdAt: Date;
	}[];
}

/**
 * Resolves the exact set of organizations a bulk block would affect.
 *
 * Every guard that prevents a bulk block from degenerating into "ban
 * everything" lives here, so the preview and the mutation can never disagree
 * about the target set:
 * - an empty or too-short search throws, so there is no unfiltered code path;
 * - the LIKE filter escapes wildcards, so "%" cannot match every row;
 * - organizations that are already blocked are excluded;
 * - organizations that still hold credits are excluded, so a bulk block can
 *   never sweep up a paying customer (see assertOrganizationDeletable);
 * - organizations the acting admin belongs to are excluded, so an admin can
 *   never lock themselves (or their own org's members) out;
 * - a filter resolving to more than MAX_BULK_BLOCK_ORGANIZATIONS throws rather
 *   than silently truncating to the first N.
 *
 * Callers mutate strictly by the returned ids, never by re-running the filter
 * as the WHERE clause of an UPDATE.
 */
async function resolveBulkBlockCandidates(
	search: string,
	adminUserId: string,
): Promise<BulkBlockCandidates> {
	const trimmed = search.trim();

	if (trimmed.length < MIN_BULK_BLOCK_SEARCH_LENGTH) {
		throw new HTTPException(400, {
			message: `Bulk blocking requires a search filter of at least ${MIN_BULK_BLOCK_SEARCH_LENGTH} characters.`,
		});
	}

	const searchFilter = buildOrganizationSearchFilter(trimmed);

	if (!searchFilter) {
		throw new HTTPException(400, {
			message: "Bulk blocking requires a search filter.",
		});
	}

	const adminOrgLinks = await db.query.userOrganization.findMany({
		where: { userId: { eq: adminUserId } },
		columns: { organizationId: true },
	});
	const adminOrgIds = [
		...new Set(adminOrgLinks.map((link) => link.organizationId)),
	];

	const candidateFilter = and(
		searchFilter,
		or(
			isNull(tables.organization.status),
			ne(tables.organization.status, "deleted"),
		),
		lte(tables.organization.credits, "0"),
		adminOrgIds.length > 0
			? notInArray(tables.organization.id, adminOrgIds)
			: undefined,
	);

	const [matchedRow] = await db
		.select({ count: sql<number>`COUNT(*)`.as("count") })
		.from(tables.organization)
		.where(searchFilter);

	const candidates = await db
		.select({
			id: tables.organization.id,
			name: tables.organization.name,
			billingEmail: tables.organization.billingEmail,
			plan: tables.organization.plan,
			status: tables.organization.status,
			createdAt: tables.organization.createdAt,
		})
		.from(tables.organization)
		.where(candidateFilter)
		.orderBy(asc(tables.organization.createdAt))
		.limit(MAX_BULK_BLOCK_ORGANIZATIONS + 1);

	if (candidates.length > MAX_BULK_BLOCK_ORGANIZATIONS) {
		throw new HTTPException(400, {
			message: `This filter matches more than ${MAX_BULK_BLOCK_ORGANIZATIONS} organizations. Narrow the search before bulk blocking.`,
		});
	}

	return {
		search: trimmed,
		matched: Number(matchedRow?.count ?? 0),
		candidates,
	};
}

const bulkBlockPreviewRoute = createRoute({
	method: "get",
	path: "/organizations/bulk-block/preview",
	request: {
		query: z.object({
			search: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						search: z.string(),
						matched: z.number(),
						blockable: z.number(),
						skipped: z.number(),
						maxBulkSize: z.number(),
						organizations: z.array(bulkBlockOrganizationSchema),
					}),
				},
			},
			description: "Organizations a bulk block would affect.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Search filter missing, too short, or too broad.",
		},
	},
});

admin.openapi(bulkBlockPreviewRoute, async (c) => {
	const user = c.get("user");
	const { search } = c.req.valid("query");

	const {
		matched,
		candidates,
		search: normalizedSearch,
	} = await resolveBulkBlockCandidates(search, user!.id);

	return c.json(
		{
			search: normalizedSearch,
			matched,
			blockable: candidates.length,
			skipped: Math.max(0, matched - candidates.length),
			maxBulkSize: MAX_BULK_BLOCK_ORGANIZATIONS,
			organizations: candidates.map((org) => ({
				id: org.id,
				name: org.name,
				billingEmail: org.billingEmail,
				plan: org.plan,
				status: org.status,
				createdAt: org.createdAt.toISOString(),
			})),
		},
		200,
	);
});

const bulkBlockOrganizationsRoute = createRoute({
	method: "post",
	path: "/organizations/bulk-block",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						search: z.string(),
						category: z.enum(ORGANIZATION_BLOCK_CATEGORIES),
						internalComment: z
							.string()
							.trim()
							.min(1)
							.max(ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH),
						reason: z.enum(ACCOUNT_BLOCK_REASONS),
						// The number of organizations the admin confirmed in the UI. The
						// server re-resolves the set and refuses to act unless it matches
						// exactly, so a filter that widened between preview and confirm
						// blocks nothing instead of blocking extra organizations.
						expectedCount: z
							.number()
							.int()
							.min(1)
							.max(MAX_BULK_BLOCK_ORGANIZATIONS),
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
						message: z.string(),
						blockedCount: z.number(),
						failedCount: z.number(),
						blocked: z.array(
							z.object({
								id: z.string(),
								name: z.string(),
								cancelledSubscriptionIds: z.array(z.string()),
								alsoBlockedOrganizationIds: z.array(z.string()),
							}),
						),
						failed: z.array(
							z.object({
								id: z.string(),
								name: z.string(),
								error: z.string(),
							}),
						),
					}),
				},
			},
			description: "Bulk block result.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Search filter missing, too short, or too broad.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description:
				"The confirmed count no longer matches the filtered organizations.",
		},
	},
});

admin.openapi(bulkBlockOrganizationsRoute, async (c) => {
	const user = c.get("user");
	const { search, expectedCount, category, internalComment, reason } =
		c.req.valid("json");
	const details = requireBlockDetails({ category, internalComment });

	const { candidates } = await resolveBulkBlockCandidates(search, user!.id);

	if (candidates.length !== expectedCount) {
		throw new HTTPException(409, {
			message: `The filter now matches ${candidates.length} blockable organization(s) but ${expectedCount} were confirmed. Nothing was blocked — re-run the search and confirm again.`,
		});
	}

	// Defensive: `expectedCount` is already validated as >= 1, so this can only
	// trip if the guards above ever change. Blocking nothing is the safe outcome.
	if (candidates.length === 0) {
		throw new HTTPException(400, {
			message: "No organizations matched the filter.",
		});
	}

	const blocked: {
		id: string;
		name: string;
		cancelledSubscriptionIds: string[];
		alsoBlockedOrganizationIds: string[];
	}[] = [];
	const failed: { id: string; name: string; error: string }[] = [];

	// Sequential on purpose: each iteration talks to Stripe, and one failure must
	// not abort the organizations that follow it.
	for (const candidate of candidates) {
		try {
			const outcome = await blockOrganizationById(candidate.id, user!.id, {
				...details,
				reason,
				source: "admin_bulk",
			});
			blocked.push({
				id: candidate.id,
				name: candidate.name,
				cancelledSubscriptionIds: outcome.cancelledSubscriptionIds,
				alsoBlockedOrganizationIds: outcome.alsoBlockedOrganizationIds,
			});
		} catch (error) {
			const message =
				error instanceof HTTPException
					? error.message
					: error instanceof Error
						? error.message
						: "Unknown error";
			logger.error(`Bulk block failed for organization ${candidate.id}`, {
				error: errorClass(error),
			});
			failed.push({ id: candidate.id, name: candidate.name, error: message });
		}
	}

	return c.json(
		{
			message:
				failed.length === 0
					? `Blocked ${blocked.length} organization(s).`
					: `Blocked ${blocked.length} organization(s), ${failed.length} failed.`,
			blockedCount: blocked.length,
			failedCount: failed.length,
			blocked,
			failed,
		},
		200,
	);
});

// --- History endpoints ---

const historyDataPointSchema = z.object({
	timestamp: z.string(),
	logsCount: z.number(),
	errorsCount: z.number(),
	clientErrorsCount: z.number(),
	gatewayErrorsCount: z.number(),
	upstreamErrorsCount: z.number(),
	cachedCount: z.number(),
	avgTtft: z.number().nullable(),
	avgDuration: z.number().nullable(),
	totalTokens: z.number(),
	totalCost: z.number(),
	...tokenBreakdownShape,
});

const historyResponseSchema = z.object({
	data: z.array(historyDataPointSchema),
});

function getHourFloor(date: Date): string {
	const d = new Date(date);
	d.setMinutes(0, 0, 0);
	return d.toISOString();
}

function mapHistoryRows(
	rows: {
		minuteTimestamp: Date;
		logsCount: number;
		errorsCount: number;
		clientErrorsCount?: number;
		gatewayErrorsCount?: number;
		upstreamErrorsCount?: number;
		cachedCount: number;
		totalDuration: number;
		totalTimeToFirstToken: number;
		timeToFirstTokenCount: number;
		totalTimeToFirstReasoningToken: number;
		timeToFirstReasoningTokenCount: number;
		totalTokens: number;
		totalCost?: number;
		inputTokens?: number;
		cachedTokens?: number;
		outputTokens?: number;
		inputCost?: number;
		cachedInputCost?: number;
		outputCost?: number;
	}[],
	costByHour: Map<string, number> = new Map(),
) {
	const requestsByHour = new Map<string, number>();
	for (const r of rows) {
		const hk = getHourFloor(r.minuteTimestamp);
		requestsByHour.set(hk, (requestsByHour.get(hk) ?? 0) + Number(r.logsCount));
	}

	return rows.map((r) => {
		const logsCount = Number(r.logsCount);
		const errorsCount = Number(r.errorsCount);
		const cachedCount = Number(r.cachedCount);
		const totalDuration = Number(r.totalDuration);
		// Only streamed requests record a time-to-first-token, so the average
		// divides by the sample count, not the request count. Reasoning-token
		// samples take precedence so thinking mappings aren't measured on their
		// (much later) first content token.
		const { total: totalTimeToFirstToken, count: timeToFirstTokenCount } =
			effectiveTtftTotals({
				totalTimeToFirstToken: Number(r.totalTimeToFirstToken),
				timeToFirstTokenCount: Number(r.timeToFirstTokenCount),
				totalTimeToFirstReasoningToken: Number(
					r.totalTimeToFirstReasoningToken,
				),
				timeToFirstReasoningTokenCount: Number(
					r.timeToFirstReasoningTokenCount,
				),
			});
		const totalTokens = Number(r.totalTokens);

		let totalCost: number;
		if (r.totalCost !== undefined && r.totalCost !== null) {
			totalCost = Number(r.totalCost);
		} else {
			const hk = getHourFloor(r.minuteTimestamp);
			const hourCost = costByHour.get(hk) ?? 0;
			const hourReqs = requestsByHour.get(hk) ?? 0;
			totalCost = hourReqs > 0 ? (logsCount / hourReqs) * hourCost : 0;
		}

		return {
			timestamp: r.minuteTimestamp.toISOString(),
			logsCount,
			errorsCount,
			clientErrorsCount: Number(r.clientErrorsCount ?? 0),
			gatewayErrorsCount: Number(r.gatewayErrorsCount ?? 0),
			upstreamErrorsCount: Number(r.upstreamErrorsCount ?? 0),
			cachedCount,
			avgTtft:
				timeToFirstTokenCount > 0
					? Math.round(totalTimeToFirstToken / timeToFirstTokenCount)
					: null,
			avgDuration: logsCount > 0 ? Math.round(totalDuration / logsCount) : null,
			totalTokens,
			totalCost,
			...toTokenBreakdown(r),
		};
	});
}

// Provider history
const getProviderHistory = createRoute({
	method: "get",
	path: "/providers/{providerId}/history",
	request: {
		params: z.object({ providerId: z.string() }),
		query: z.object({
			window: historyWindowSchema.default("4h").optional(),
			mode: catalogUsageModeSchema.default("total").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: historyResponseSchema.openapi({}) },
			},
			description: "Provider history timeseries.",
		},
	},
});

admin.openapi(getProviderHistory, async (c) => {
	const { providerId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "4h";
	const mode = query.mode ?? "total";
	const startDate = getHistoryStartDate(window);
	const hourly = isHourlyWindow(window);
	const { table: mph, bucket: mphTs } = pickMappingHistoryTable(hourly);
	const rangeStart = hourly ? floorToHourStart(startDate) : startDate;
	const rows = await db
		.select({
			minuteTimestamp: mphTs,
			logsCount: sql<number>`SUM(${mph.logsCount})`.as("logs_count"),
			errorsCount: sql<number>`SUM(${mph.errorsCount})`.as("errors_count"),
			clientErrorsCount: sql<number>`SUM(${mph.clientErrorsCount})`.as(
				"client_errors_count",
			),
			gatewayErrorsCount: sql<number>`SUM(${mph.gatewayErrorsCount})`.as(
				"gateway_errors_count",
			),
			upstreamErrorsCount: sql<number>`SUM(${mph.upstreamErrorsCount})`.as(
				"upstream_errors_count",
			),
			cachedCount: sql<number>`SUM(${mph.cachedCount})`.as("cached_count"),
			totalDuration: sql<number>`SUM(${mph.totalDuration})`.as(
				"total_duration",
			),
			totalTimeToFirstToken: sql<number>`SUM(${mph.totalTimeToFirstToken})`.as(
				"total_ttft",
			),
			timeToFirstTokenCount: sql<number>`SUM(${mph.timeToFirstTokenCount})`.as(
				"ttft_count",
			),
			totalTimeToFirstReasoningToken:
				sql<number>`SUM(${mph.totalTimeToFirstReasoningToken})`.as(
					"total_ttfrt",
				),
			timeToFirstReasoningTokenCount:
				sql<number>`SUM(${mph.timeToFirstReasoningTokenCount})`.as(
					"ttfrt_count",
				),
			totalTokens: sql<number>`SUM(${mph.totalTokens})`.as("total_tokens"),
			totalCost:
				sql<number>`SUM(cast(${mph.totalCost} as double precision))`.as(
					"total_cost",
				),
			...tokenBreakdownSums(mph),
		})
		.from(mph)
		.where(
			and(
				eq(mph.providerId, providerId),
				gte(mphTs, rangeStart),
				mode === "total" ? undefined : eq(mph.usedMode, mode),
				countMappingHistoryOnce(mph, mphTs),
			),
		)
		.groupBy(mphTs)
		.orderBy(asc(mphTs));

	return c.json({
		data: await fillIdleHistory({
			rows: mapHistoryRows(rows),
			idle: {
				logsCount: 0,
				errorsCount: 0,
				clientErrorsCount: 0,
				gatewayErrorsCount: 0,
				upstreamErrorsCount: 0,
				cachedCount: 0,
				avgTtft: null,
				avgDuration: null,
				totalTokens: 0,
				totalCost: 0,
				...toTokenBreakdown({}),
			},
			hourly,
			from: rangeStart,
			providerId,
		}),
	});
});

// Model history
const getModelHistory = createRoute({
	method: "get",
	path: "/models/{modelId}/history",
	request: {
		params: z.object({ modelId: z.string() }),
		query: z
			.object({
				window: historyWindowSchema.default("4h").optional(),
				projectId: z.string().optional(),
				mode: catalogUsageModeSchema.default("total").optional(),
			})
			.superRefine(rejectProjectScopedCatalogUsageMode),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: historyResponseSchema.openapi({}) },
			},
			description: "Model history timeseries.",
		},
	},
});

admin.openapi(getModelHistory, async (c) => {
	const { modelId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "4h";
	const projectId = query.projectId;
	const mode = query.mode ?? "total";
	const startDate = getHistoryStartDate(window);

	if (projectId) {
		const hourStartDate = new Date(startDate);
		hourStartDate.setMinutes(0, 0, 0);
		const rows = await db
			.select({
				hourTimestamp: projectHourlyModelStats.hourTimestamp,
				logsCount: sql<number>`SUM(${projectHourlyModelStats.requestCount})`.as(
					"logs_count",
				),
				errorsCount: sql<number>`SUM(${projectHourlyModelStats.errorCount})`.as(
					"errors_count",
				),
				cachedCount: sql<number>`SUM(${projectHourlyModelStats.cacheCount})`.as(
					"cached_count",
				),
				totalTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC))`.as(
						"total_tokens",
					),
				cost: sql<number>`SUM(cast(${projectHourlyModelStats.cost} as double precision))`.as(
					"cost",
				),
				inputTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.inputTokens} AS NUMERIC))`.as(
						"input_tokens",
					),
				cachedTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.cachedTokens} AS NUMERIC))`.as(
						"cached_tokens",
					),
				cacheWriteTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.cacheWriteTokens} AS NUMERIC))`.as(
						"cache_write_tokens",
					),
				outputTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.outputTokens} AS NUMERIC))`.as(
						"output_tokens",
					),
				inputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.inputCost} as double precision))`.as(
						"input_cost",
					),
				cachedInputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.cachedInputCost} as double precision))`.as(
						"cached_input_cost",
					),
				cacheWriteInputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.cacheWriteInputCost} as double precision))`.as(
						"cache_write_input_cost",
					),
				outputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.outputCost} as double precision))`.as(
						"output_cost",
					),
			})
			.from(projectHourlyModelStats)
			.where(
				and(
					eq(projectHourlyModelStats.projectId, projectId),
					eq(projectHourlyModelStats.usedModel, modelId),
					gte(projectHourlyModelStats.hourTimestamp, hourStartDate),
				),
			)
			.groupBy(projectHourlyModelStats.hourTimestamp)
			.orderBy(asc(projectHourlyModelStats.hourTimestamp));

		return c.json({
			data: rows.map((r) => ({
				timestamp: r.hourTimestamp.toISOString(),
				logsCount: Number(r.logsCount),
				errorsCount: Number(r.errorsCount),
				clientErrorsCount: 0,
				gatewayErrorsCount: 0,
				upstreamErrorsCount: 0,
				cachedCount: Number(r.cachedCount),
				avgTtft: null,
				avgDuration: null,
				totalTokens: Number(r.totalTokens),
				totalCost: Number(r.cost),
				...toTokenBreakdown(r),
			})),
		});
	}

	const hourly = isHourlyWindow(window);
	const { table: mh, bucket: mhTs } = pickModelHistoryTable(hourly);
	const rangeStart = hourly ? floorToHourStart(startDate) : startDate;
	const rows = await db
		.select({
			minuteTimestamp: mhTs,
			logsCount: sql<number>`SUM(${mh.logsCount})`.as("logs_count"),
			errorsCount: sql<number>`SUM(${mh.errorsCount})`.as("errors_count"),
			clientErrorsCount: sql<number>`SUM(${mh.clientErrorsCount})`.as(
				"client_errors_count",
			),
			gatewayErrorsCount: sql<number>`SUM(${mh.gatewayErrorsCount})`.as(
				"gateway_errors_count",
			),
			upstreamErrorsCount: sql<number>`SUM(${mh.upstreamErrorsCount})`.as(
				"upstream_errors_count",
			),
			cachedCount: sql<number>`SUM(${mh.cachedCount})`.as("cached_count"),
			totalDuration: sql<number>`SUM(${mh.totalDuration})`.as("total_duration"),
			totalTimeToFirstToken: sql<number>`SUM(${mh.totalTimeToFirstToken})`.as(
				"total_ttft",
			),
			timeToFirstTokenCount: sql<number>`SUM(${mh.timeToFirstTokenCount})`.as(
				"ttft_count",
			),
			totalTimeToFirstReasoningToken:
				sql<number>`SUM(${mh.totalTimeToFirstReasoningToken})`.as(
					"total_ttfrt",
				),
			timeToFirstReasoningTokenCount:
				sql<number>`SUM(${mh.timeToFirstReasoningTokenCount})`.as(
					"ttfrt_count",
				),
			totalTokens: sql<number>`SUM(${mh.totalTokens})`.as("total_tokens"),
			totalCost: sql<number>`SUM(cast(${mh.totalCost} as double precision))`.as(
				"total_cost",
			),
			...tokenBreakdownSums(mh),
		})
		.from(mh)
		.where(
			and(
				eq(mh.modelId, modelId),
				gte(mhTs, rangeStart),
				mode === "total" ? undefined : eq(mh.usedMode, mode),
			),
		)
		.groupBy(mhTs)
		.orderBy(asc(mhTs));

	return c.json({
		data: await fillIdleHistory({
			rows: mapHistoryRows(rows),
			idle: {
				logsCount: 0,
				errorsCount: 0,
				clientErrorsCount: 0,
				gatewayErrorsCount: 0,
				upstreamErrorsCount: 0,
				cachedCount: 0,
				avgTtft: null,
				avgDuration: null,
				totalTokens: 0,
				totalCost: 0,
				...toTokenBreakdown({}),
			},
			hourly,
			from: rangeStart,
			modelId,
		}),
	});
});

// Mapping history (provider + model)
const getMappingHistory = createRoute({
	method: "get",
	path: "/providers/{providerId}/models/{modelId}/history",
	request: {
		params: z.object({
			providerId: z.string(),
			modelId: z.string(),
		}),
		query: z
			.object({
				window: historyWindowSchema.default("4h").optional(),
				projectId: z.string().optional(),
				region: z.string().optional(),
				mode: catalogUsageModeSchema.default("total").optional(),
			})
			.superRefine(rejectProjectScopedCatalogUsageMode),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: historyResponseSchema.openapi({}) },
			},
			description: "Provider-model mapping history timeseries.",
		},
	},
});

admin.openapi(getMappingHistory, async (c) => {
	const { providerId, modelId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "4h";
	const projectId = query.projectId;
	const region = query.region;
	const mode = query.mode ?? "total";
	const startDate = getHistoryStartDate(window);
	const hourStartDate = new Date(startDate);
	hourStartDate.setMinutes(0, 0, 0);

	if (projectId) {
		const rows = await db
			.select({
				hourTimestamp: projectHourlyModelStats.hourTimestamp,
				logsCount: sql<number>`SUM(${projectHourlyModelStats.requestCount})`.as(
					"logs_count",
				),
				errorsCount: sql<number>`SUM(${projectHourlyModelStats.errorCount})`.as(
					"errors_count",
				),
				cachedCount: sql<number>`SUM(${projectHourlyModelStats.cacheCount})`.as(
					"cached_count",
				),
				totalTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC))`.as(
						"total_tokens",
					),
				cost: sql<number>`SUM(cast(${projectHourlyModelStats.cost} as double precision))`.as(
					"cost",
				),
				inputTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.inputTokens} AS NUMERIC))`.as(
						"input_tokens",
					),
				cachedTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.cachedTokens} AS NUMERIC))`.as(
						"cached_tokens",
					),
				cacheWriteTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.cacheWriteTokens} AS NUMERIC))`.as(
						"cache_write_tokens",
					),
				outputTokens:
					sql<number>`SUM(CAST(${projectHourlyModelStats.outputTokens} AS NUMERIC))`.as(
						"output_tokens",
					),
				inputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.inputCost} as double precision))`.as(
						"input_cost",
					),
				cachedInputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.cachedInputCost} as double precision))`.as(
						"cached_input_cost",
					),
				cacheWriteInputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.cacheWriteInputCost} as double precision))`.as(
						"cache_write_input_cost",
					),
				outputCost:
					sql<number>`SUM(cast(${projectHourlyModelStats.outputCost} as double precision))`.as(
						"output_cost",
					),
			})
			.from(projectHourlyModelStats)
			.where(
				and(
					eq(projectHourlyModelStats.projectId, projectId),
					eq(projectHourlyModelStats.usedProvider, providerId),
					eq(projectHourlyModelStats.usedModel, modelId),
					gte(projectHourlyModelStats.hourTimestamp, hourStartDate),
				),
			)
			.groupBy(projectHourlyModelStats.hourTimestamp)
			.orderBy(asc(projectHourlyModelStats.hourTimestamp));

		return c.json({
			data: rows.map((r) => ({
				timestamp: r.hourTimestamp.toISOString(),
				logsCount: Number(r.logsCount),
				errorsCount: Number(r.errorsCount),
				clientErrorsCount: 0,
				gatewayErrorsCount: 0,
				upstreamErrorsCount: 0,
				cachedCount: Number(r.cachedCount),
				avgTtft: null,
				avgDuration: null,
				totalTokens: Number(r.totalTokens),
				totalCost: Number(r.cost),
				...toTokenBreakdown(r),
			})),
		});
	}

	const hourly = isHourlyWindow(window);
	const { table: mph, bucket: mphTs } = pickMappingHistoryTable(hourly);
	const rangeStart = hourly ? floorToHourStart(startDate) : startDate;
	const regionMappingFilter =
		region !== undefined
			? inArray(
					mph.modelProviderMappingId,
					db
						.select({ id: tables.modelProviderMapping.id })
						.from(tables.modelProviderMapping)
						.where(
							and(
								eq(tables.modelProviderMapping.providerId, providerId),
								eq(tables.modelProviderMapping.modelId, modelId),
								eq(tables.modelProviderMapping.region, region),
							),
						),
				)
			: countMappingHistoryOnce(mph, mphTs);

	const rows = await db
		.select({
			minuteTimestamp: mphTs,
			logsCount: sql<number>`SUM(${mph.logsCount})`.as("logs_count"),
			errorsCount: sql<number>`SUM(${mph.errorsCount})`.as("errors_count"),
			clientErrorsCount: sql<number>`SUM(${mph.clientErrorsCount})`.as(
				"client_errors_count",
			),
			gatewayErrorsCount: sql<number>`SUM(${mph.gatewayErrorsCount})`.as(
				"gateway_errors_count",
			),
			upstreamErrorsCount: sql<number>`SUM(${mph.upstreamErrorsCount})`.as(
				"upstream_errors_count",
			),
			cachedCount: sql<number>`SUM(${mph.cachedCount})`.as("cached_count"),
			totalDuration: sql<number>`SUM(${mph.totalDuration})`.as(
				"total_duration",
			),
			totalTimeToFirstToken: sql<number>`SUM(${mph.totalTimeToFirstToken})`.as(
				"total_ttft",
			),
			timeToFirstTokenCount: sql<number>`SUM(${mph.timeToFirstTokenCount})`.as(
				"ttft_count",
			),
			totalTimeToFirstReasoningToken:
				sql<number>`SUM(${mph.totalTimeToFirstReasoningToken})`.as(
					"total_ttfrt",
				),
			timeToFirstReasoningTokenCount:
				sql<number>`SUM(${mph.timeToFirstReasoningTokenCount})`.as(
					"ttfrt_count",
				),
			totalTokens: sql<number>`SUM(${mph.totalTokens})`.as("total_tokens"),
			totalCost:
				sql<number>`SUM(cast(${mph.totalCost} as double precision))`.as(
					"total_cost",
				),
			...tokenBreakdownSums(mph),
		})
		.from(mph)
		.where(
			and(
				eq(mph.providerId, providerId),
				eq(mph.modelId, modelId),
				gte(mphTs, rangeStart),
				mode === "total" ? undefined : eq(mph.usedMode, mode),
				regionMappingFilter,
			),
		)
		.groupBy(mphTs)
		.orderBy(asc(mphTs));

	return c.json({
		data: await fillIdleHistory({
			rows: mapHistoryRows(rows),
			idle: {
				logsCount: 0,
				errorsCount: 0,
				clientErrorsCount: 0,
				gatewayErrorsCount: 0,
				upstreamErrorsCount: 0,
				cachedCount: 0,
				avgTtft: null,
				avgDuration: null,
				totalTokens: 0,
				totalCost: 0,
				...toTokenBreakdown({}),
			},
			hourly,
			from: rangeStart,
			providerId,
			modelId,
			region,
		}),
	});
});

// Provider detail – aggregated stats + per-model breakdown for the window
const providerModelStatsSchema = z.object({
	modelId: z.string(),
	externalId: z.string(),
	mappingId: z.string(),
	region: z.string().nullable(),
	status: z.string(),
	// Set while the carrier has paused its Airside listing of this model, which
	// takes the mapping out of service.
	airsidePausedAt: z.string().nullable(),
	logsCount: z.number(),
	errorsCount: z.number(),
	clientErrorsCount: z.number(),
	gatewayErrorsCount: z.number(),
	upstreamErrorsCount: z.number(),
	cachedCount: z.number(),
	avgTimeToFirstToken: z.number().nullable(),
	totalCost: z.number(),
	...tokenBreakdownShape,
	updatedAt: z.string(),
});

const providerDetailSchema = z.object({
	provider: z.object({
		id: z.string(),
		name: z.string(),
		color: z.string().nullable(),
		description: z.string(),
		website: z.string().nullable(),
		status: z.string(),
		logsCount: z.number(),
		errorsCount: z.number(),
		clientErrorsCount: z.number(),
		gatewayErrorsCount: z.number(),
		upstreamErrorsCount: z.number(),
		cachedCount: z.number(),
		avgTimeToFirstToken: z.number().nullable(),
		modelCount: z.number(),
		...tokenBreakdownShape,
		updatedAt: z.string(),
	}),
	// Present only when the provider is an Airside carrier, i.e. a provider
	// company holds an active claim on it.
	airside: z
		.object({
			company: z.object({ id: z.string(), name: z.string() }),
			claimKind: z.enum(["catalogue", "custom"]),
			discountPercent: z.number(),
			marginPercent: z.number(),
			// Signed routing-price adjustment (negative = boosted).
			routingAdjustment: z.number(),
			settingsUpdatedAt: z.string(),
			// Everything the carrier configured in the Airside portal.
			settings: z.object({
				claimId: z.string(),
				matchedDomain: z.string(),
				customName: z.string().nullable(),
				customBaseUrl: z.string().nullable(),
				customDescription: z.string().nullable(),
				logoUrl: z.string().nullable(),
				iconUrl: z.string().nullable(),
				hasPendingBranding: z.boolean(),

				claimedAt: z.string(),
				approvedAt: z.string().nullable(),
				companyWebsite: z.string().nullable(),
				// Portal crew; owners can manage members and billing.
				members: z.array(
					z.object({
						id: z.string(),
						email: z.string(),
						name: z.string().nullable(),
						role: z.enum(["owner", "member"]),
					}),
				),
				paymentStatus: z.enum(["unpaid", "paid"]),
				paidAt: z.string().nullable(),
				listingInviteCode: z.string().nullable(),
				billingMode: z.enum(AIRSIDE_BILLING_MODES),
				autoApproveFares: z.boolean(),
				// Extends it to changes filed with an Airside API key.
				autoApproveApiFares: z.boolean(),
				// Who of us last changed either of the two.
				approvalChange: z
					.object({ email: z.string().nullable(), changedAt: z.string() })
					.nullable(),
				domains: z.array(
					z.object({
						domain: z.string(),
						verificationMethod: z.enum(["dns", "email"]),
						verifiedAt: z.string().nullable(),
					}),
				),
				// The auditor's documents behind the stated certifications.
				auditReports: z.array(adminAuditReportSchema),
				// Active listings, the models a fare override can target.
				listedModels: z.array(z.string()),
				modelOverrides: z.array(
					z.object({
						modelId: z.string(),
						discountPercent: z.number(),
						marginPercent: z.number(),
						routingAdjustment: z.number(),
						updatedAt: z.string(),
					}),
				),
				pendingFilings: z.array(
					z.object({
						id: z.string(),
						modelId: z.string().nullable(),
						discountPercent: z.number(),
						marginPercent: z.number(),
						routingAdjustment: z.number(),
						createdAt: z.string(),
					}),
				),
			}),
		})
		.nullable(),
	models: z.array(providerModelStatsSchema),
});

const getProviderDetail = createRoute({
	method: "get",
	path: "/providers/{providerId}",
	request: {
		params: z.object({ providerId: z.string() }),
		query: z.object({
			window: historyWindowSchema.default("4h").optional(),
			mode: catalogUsageModeSchema.default("total").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: providerDetailSchema.openapi({}) },
			},
			description: "Provider detail with per-model stats.",
		},
	},
});

admin.openapi(getProviderDetail, async (c) => {
	const { providerId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "4h";
	const mode = query.mode ?? "total";
	const startDate = getHistoryStartDate(window);

	const providerRow = await db.query.provider.findFirst({
		where: { id: { eq: providerId } },
	});

	if (!providerRow) {
		throw new HTTPException(404, { message: "Provider not found" });
	}

	// For windows longer than 24h, aggregate the hourly rollup so long ranges
	// don't scan minute rows (sums are identical either way).
	const hourly = isHourlyWindow(window);
	const { table: mph, bucket: mphTs } = pickMappingHistoryTable(hourly);
	const rangeStart = hourly ? floorToHourStart(startDate) : startDate;
	const [mappings, statsRows, airsideRows] = await Promise.all([
		db
			.select({
				id: tables.modelProviderMapping.id,
				modelId: tables.modelProviderMapping.modelId,
				externalId: tables.modelProviderMapping.externalId,
				region: tables.modelProviderMapping.region,
				status: tables.modelProviderMapping.status,
				avgTimeToFirstToken: sql<
					number | null
				>`COALESCE(${tables.modelProviderMapping.avgTimeToFirstReasoningToken}, ${tables.modelProviderMapping.avgTimeToFirstToken})`.as(
					"avgTimeToFirstToken",
				),
				updatedAt: tables.modelProviderMapping.updatedAt,
			})
			.from(tables.modelProviderMapping)
			.where(eq(tables.modelProviderMapping.providerId, providerId)),
		db
			.select({
				modelId: mph.modelId,
				logsCount: sql<number>`COALESCE(SUM(${mph.logsCount}), 0)`.as(
					"logs_count",
				),
				errorsCount: sql<number>`COALESCE(SUM(${mph.errorsCount}), 0)`.as(
					"errors_count",
				),
				clientErrorsCount:
					sql<number>`COALESCE(SUM(${mph.clientErrorsCount}), 0)`.as(
						"client_errors_count",
					),
				gatewayErrorsCount:
					sql<number>`COALESCE(SUM(${mph.gatewayErrorsCount}), 0)`.as(
						"gateway_errors_count",
					),
				upstreamErrorsCount:
					sql<number>`COALESCE(SUM(${mph.upstreamErrorsCount}), 0)`.as(
						"upstream_errors_count",
					),
				cachedCount: sql<number>`COALESCE(SUM(${mph.cachedCount}), 0)`.as(
					"cached_count",
				),
				totalTtft:
					sql<number>`COALESCE(SUM(${mph.totalTimeToFirstToken}), 0)`.as(
						"total_ttft",
					),
				ttftCount:
					sql<number>`COALESCE(SUM(${mph.timeToFirstTokenCount}), 0)`.as(
						"ttft_count",
					),
				totalTtfrt:
					sql<number>`COALESCE(SUM(${mph.totalTimeToFirstReasoningToken}), 0)`.as(
						"total_ttfrt",
					),
				ttfrtCount:
					sql<number>`COALESCE(SUM(${mph.timeToFirstReasoningTokenCount}), 0)`.as(
						"ttfrt_count",
					),
				totalCost:
					sql<number>`COALESCE(SUM(cast(${mph.totalCost} as double precision)), 0)`.as(
						"total_cost",
					),
				...tokenBreakdownSums(mph),
			})
			.from(mph)
			.where(
				and(
					eq(mph.providerId, providerId),
					gte(mphTs, rangeStart),
					mode === "total" ? undefined : eq(mph.usedMode, mode),
					countMappingHistoryOnce(mph, mphTs),
				),
			)
			.groupBy(mph.modelId),
		db
			.select({
				claim: {
					id: tables.providerClaim.id,
					matchedDomain: tables.providerClaim.matchedDomain,
					customName: tables.providerClaim.customName,
					customBaseUrl: tables.providerClaim.customBaseUrl,
					customDescription: tables.providerClaim.customDescription,
					logoUrl: tables.providerClaim.logoUrl,
					iconUrl: tables.providerClaim.iconUrl,
					pendingBranding: tables.providerClaim.pendingBranding,

					billingMode: tables.providerClaim.billingMode,
					autoApproveFares: tables.providerClaim.autoApproveFares,
					autoApproveApiFares: tables.providerClaim.autoApproveApiFares,
					createdAt: tables.providerClaim.createdAt,
					reviewedAt: tables.providerClaim.reviewedAt,
				},
				claimKind: tables.providerClaim.kind,
				claimUpdatedAt: tables.providerClaim.updatedAt,
				companyId: tables.providerCompany.id,
				companyName: tables.providerCompany.name,
				companyWebsite: tables.providerCompany.website,
				paymentStatus: tables.providerCompany.paymentStatus,
				paidAt: tables.providerCompany.paidAt,
				listingInviteCode: tables.providerCompany.listingInviteCode,
				discountPercent: tables.providerRoutingSettings.discountPercent,
				marginPercent: tables.providerRoutingSettings.marginPercent,
				settingsUpdatedAt: tables.providerRoutingSettings.updatedAt,
			})
			.from(tables.providerClaim)
			.innerJoin(
				tables.providerCompany,
				eq(tables.providerClaim.providerCompanyId, tables.providerCompany.id),
			)
			.leftJoin(
				tables.providerRoutingSettings,
				and(
					eq(
						tables.providerRoutingSettings.providerId,
						tables.providerClaim.providerId,
					),
					isNull(tables.providerRoutingSettings.modelId),
				),
			)
			.where(
				and(
					eq(tables.providerClaim.providerId, providerId),
					eq(tables.providerClaim.status, "active"),
				),
			)
			.limit(1),
	]);

	const statsByModel = new Map(statsRows.map((r) => [r.modelId, r]));

	const carrier = airsideRows[0];
	// Approving a claim always creates the default routing row, but fall back
	// to the column defaults so a carrier still renders if it is missing.
	const carrierDiscount = Number(carrier?.discountPercent ?? 0);
	const carrierMargin = Number(carrier?.marginPercent ?? 0.2);
	const [
		carrierDomains,
		carrierOverrides,
		carrierFilings,
		carrierModels,
		carrierMembers,
		carrierReports,
		approvalChange,
	] = carrier
		? await Promise.all([
				db.query.providerCompanyDomain.findMany({
					where: { providerCompanyId: { eq: carrier.companyId } },
					orderBy: { domain: "asc" },
				}),
				db.query.providerRoutingSettings.findMany({
					where: {
						providerId: { eq: providerId },
						modelId: { isNotNull: true },
					},
					orderBy: { modelId: "asc" },
				}),
				db.query.providerRoutingFiling.findMany({
					where: {
						providerId: { eq: providerId },
						status: { eq: "pending" },
					},
					orderBy: { createdAt: "asc" },
				}),
				db.query.providerDraftModel.findMany({
					where: { providerId: { eq: providerId }, status: { eq: "active" } },
					columns: { modelName: true, pausedAt: true },
					orderBy: { modelName: "asc" },
				}),
				db.query.providerCompanyMember.findMany({
					where: { providerCompanyId: { eq: carrier.companyId } },
					with: { user: true },
					orderBy: { createdAt: "asc" },
				}),
				adminAuditReportsByClaim([carrier.claim.id]),
				latestApprovalChange(carrier.companyId, carrier.claim.id),
			])
		: [[], [], [], [], [], new Map<string, AdminAuditReport[]>(), null];
	const fareFields = (row: {
		discountPercent: string;
		marginPercent: string;
	}) => {
		const discountPercent = Number(row.discountPercent);
		const marginPercent = Number(row.marginPercent);
		return {
			discountPercent,
			marginPercent,
			routingAdjustment: computeAirsideAdjustment(
				discountPercent,
				marginPercent,
			),
		};
	};

	const pausedAtByModel = new Map(
		carrierModels.flatMap((m) =>
			m.pausedAt ? [[m.modelName, m.pausedAt.toISOString()] as const] : [],
		),
	);
	const modelsOut = mappings.map((m) => {
		const s = statsByModel.get(m.modelId);
		const logsCount = Number(s?.logsCount ?? 0);
		const cachedCount = Number(s?.cachedCount ?? 0);
		// Only streamed requests record a time-to-first-token, so the average
		// divides by the sample count, not the request count. Reasoning-token
		// samples take precedence so thinking mappings aren't measured on their
		// (much later) first content token.
		const { total: totalTtft, count: ttftCount } = effectiveTtftTotals({
			totalTimeToFirstToken: Number(s?.totalTtft ?? 0),
			timeToFirstTokenCount: Number(s?.ttftCount ?? 0),
			totalTimeToFirstReasoningToken: Number(s?.totalTtfrt ?? 0),
			timeToFirstReasoningTokenCount: Number(s?.ttfrtCount ?? 0),
		});
		const avgTtft = ttftCount > 0 ? totalTtft / ttftCount : null;
		return {
			modelId: m.modelId,
			externalId: m.externalId,
			mappingId: m.id,
			region: m.region,
			status: m.status,
			airsidePausedAt: pausedAtByModel.get(m.modelId) ?? null,
			logsCount,
			errorsCount: Number(s?.errorsCount ?? 0),
			clientErrorsCount: Number(s?.clientErrorsCount ?? 0),
			gatewayErrorsCount: Number(s?.gatewayErrorsCount ?? 0),
			upstreamErrorsCount: Number(s?.upstreamErrorsCount ?? 0),
			cachedCount,
			avgTimeToFirstToken:
				avgTtft ?? (mode === "total" ? m.avgTimeToFirstToken : null),
			totalCost: Number(s?.totalCost ?? 0),
			...toTokenBreakdown(s),
			updatedAt: m.updatedAt.toISOString(),
		};
	});

	const agg = statsRows.reduce(
		(acc, r) => {
			acc.logsCount += Number(r.logsCount ?? 0);
			acc.errorsCount += Number(r.errorsCount ?? 0);
			acc.clientErrorsCount += Number(r.clientErrorsCount ?? 0);
			acc.gatewayErrorsCount += Number(r.gatewayErrorsCount ?? 0);
			acc.upstreamErrorsCount += Number(r.upstreamErrorsCount ?? 0);
			acc.cachedCount += Number(r.cachedCount ?? 0);
			acc.totalTtft += Number(r.totalTtft ?? 0);
			acc.ttftCount += Number(r.ttftCount ?? 0);
			acc.totalTtfrt += Number(r.totalTtfrt ?? 0);
			acc.ttfrtCount += Number(r.ttfrtCount ?? 0);
			addTokenBreakdown(acc.breakdown, r);
			return acc;
		},
		{
			logsCount: 0,
			errorsCount: 0,
			clientErrorsCount: 0,
			gatewayErrorsCount: 0,
			upstreamErrorsCount: 0,
			cachedCount: 0,
			totalTtft: 0,
			ttftCount: 0,
			totalTtfrt: 0,
			ttfrtCount: 0,
			breakdown: { ...EMPTY_TOKEN_BREAKDOWN },
		},
	);
	// The lifetime fallback counters blend every mode, so a narrowed view
	// reports the window's sums only.
	const hasWindowData = mode !== "total" || agg.logsCount > 0;
	const { total: aggEffectiveTtft, count: aggEffectiveTtftCount } =
		effectiveTtftTotals({
			totalTimeToFirstToken: agg.totalTtft,
			timeToFirstTokenCount: agg.ttftCount,
			totalTimeToFirstReasoningToken: agg.totalTtfrt,
			timeToFirstReasoningTokenCount: agg.ttfrtCount,
		});
	const aggAvgTtft =
		aggEffectiveTtftCount > 0 ? aggEffectiveTtft / aggEffectiveTtftCount : null;

	return c.json({
		provider: {
			id: providerRow.id,
			name: providerRow.name,
			color: providerRow.color,
			description: providerRow.description,
			website: providerRow.website,
			status: providerRow.status,
			logsCount: hasWindowData ? agg.logsCount : providerRow.logsCount,
			errorsCount: hasWindowData ? agg.errorsCount : providerRow.errorsCount,
			clientErrorsCount: hasWindowData
				? agg.clientErrorsCount
				: providerRow.clientErrorsCount,
			gatewayErrorsCount: hasWindowData
				? agg.gatewayErrorsCount
				: providerRow.gatewayErrorsCount,
			upstreamErrorsCount: hasWindowData
				? agg.upstreamErrorsCount
				: providerRow.upstreamErrorsCount,
			cachedCount: hasWindowData ? agg.cachedCount : providerRow.cachedCount,
			avgTimeToFirstToken:
				aggAvgTtft ??
				(mode === "total"
					? (providerRow.avgTimeToFirstReasoningToken ??
						providerRow.avgTimeToFirstToken)
					: null),
			modelCount: mappings.length,
			...agg.breakdown,
			updatedAt: providerRow.updatedAt.toISOString(),
		},
		airside: carrier
			? {
					company: { id: carrier.companyId, name: carrier.companyName },
					claimKind: effectiveClaimKind({
						kind: carrier.claimKind,
						providerId,
					}),
					discountPercent: carrierDiscount,
					marginPercent: carrierMargin,
					routingAdjustment: computeAirsideAdjustment(
						carrierDiscount,
						carrierMargin,
					),
					settingsUpdatedAt: (
						carrier.settingsUpdatedAt ?? carrier.claimUpdatedAt
					).toISOString(),
					settings: {
						claimId: carrier.claim.id,
						matchedDomain: carrier.claim.matchedDomain,
						customName: carrier.claim.customName,
						customBaseUrl: carrier.claim.customBaseUrl,
						customDescription: carrier.claim.customDescription,
						logoUrl: carrier.claim.logoUrl,
						iconUrl: carrier.claim.iconUrl,
						hasPendingBranding: carrier.claim.pendingBranding !== null,

						claimedAt: carrier.claim.createdAt.toISOString(),
						approvedAt: carrier.claim.reviewedAt?.toISOString() ?? null,
						companyWebsite: carrier.companyWebsite,
						members: carrierMembers.map((member) => ({
							id: member.id,
							email: member.user?.email ?? "",
							name: member.user?.name ?? null,
							role: member.role,
						})),
						paymentStatus: carrier.paymentStatus,
						paidAt: carrier.paidAt?.toISOString() ?? null,
						listingInviteCode: carrier.listingInviteCode,
						billingMode: carrier.claim.billingMode,
						autoApproveFares: carrier.claim.autoApproveFares,
						autoApproveApiFares: carrier.claim.autoApproveApiFares,
						approvalChange,
						domains: carrierDomains.map((d) => ({
							domain: d.domain,
							verificationMethod: d.verificationMethod,
							verifiedAt: d.verifiedAt?.toISOString() ?? null,
						})),
						auditReports: carrierReports.get(carrier.claim.id) ?? [],
						listedModels: carrierModels.map((m) => m.modelName),
						modelOverrides: carrierOverrides.flatMap((row) =>
							row.modelId
								? [
										{
											modelId: row.modelId,
											...fareFields(row),
											updatedAt: row.updatedAt.toISOString(),
										},
									]
								: [],
						),
						pendingFilings: carrierFilings.map((row) => ({
							id: row.id,
							modelId: row.modelId,
							...fareFields(row),
							createdAt: row.createdAt.toISOString(),
						})),
					},
				}
			: null,
		models: modelsOut,
	});
});

// Mapping detail – aggregated stats for a provider/model mapping in the window
const mappingDetailSchema = z.object({
	mapping: z.object({
		id: z.string(),
		modelId: z.string(),
		externalId: z.string(),
		providerId: z.string(),
		providerName: z.string(),
		region: z.string().nullable(),
		status: z.string(),
		inputPrice: z.string().nullable(),
		outputPrice: z.string().nullable(),
		cachedInputPrice: z.string().nullable(),
		cacheWriteInputPrice: z.string().nullable(),
		cacheWriteInputPrice1h: z.string().nullable(),
		imageInputPrice: z.string().nullable(),
		requestPrice: z.string().nullable(),
		contextSize: z.number().nullable(),
		maxOutput: z.number().nullable(),
		streaming: z.boolean(),
		logsCount: z.number(),
		errorsCount: z.number(),
		clientErrorsCount: z.number(),
		gatewayErrorsCount: z.number(),
		upstreamErrorsCount: z.number(),
		completedCount: z.number(),
		lengthLimitCount: z.number(),
		contentFilterCount: z.number(),
		toolCallsCount: z.number(),
		canceledCount: z.number(),
		unknownFinishCount: z.number(),
		cachedCount: z.number(),
		avgTimeToFirstToken: z.number().nullable(),
		totalCost: z.number(),
		...tokenBreakdownShape,
		updatedAt: z.string(),
	}),
});

const getMappingDetail = createRoute({
	method: "get",
	path: "/providers/{providerId}/models/{modelId}",
	request: {
		params: z.object({
			providerId: z.string(),
			modelId: z.string(),
		}),
		query: z.object({
			window: historyWindowSchema.default("4h").optional(),
			region: z.string().optional(),
			mode: catalogUsageModeSchema.default("total").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: mappingDetailSchema.openapi({}) },
			},
			description: "Mapping detail with aggregated stats for the window.",
		},
	},
});

// The window the worker's per-mapping rolling counters cover.
const ROLLING_STATS_WINDOW_MS = 60 * 60 * 1000;

admin.openapi(getMappingDetail, async (c) => {
	const { providerId, modelId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "4h";
	const region = query.region;
	const mode = query.mode ?? "total";
	const startDate = getHistoryStartDate(window);

	const mappingRow = await db
		.select({
			id: tables.modelProviderMapping.id,
			modelId: tables.modelProviderMapping.modelId,
			externalId: tables.modelProviderMapping.externalId,
			providerId: tables.modelProviderMapping.providerId,
			providerName: tables.provider.name,
			region: tables.modelProviderMapping.region,
			status: tables.modelProviderMapping.status,
			inputPrice: tables.modelProviderMapping.inputPrice,
			outputPrice: tables.modelProviderMapping.outputPrice,
			cachedInputPrice: tables.modelProviderMapping.cachedInputPrice,
			cacheWriteInputPrice: tables.modelProviderMapping.cacheWriteInputPrice,
			cacheWriteInputPrice1h:
				tables.modelProviderMapping.cacheWriteInputPrice1h,
			imageInputPrice: tables.modelProviderMapping.imageInputPrice,
			requestPrice: tables.modelProviderMapping.requestPrice,
			contextSize: tables.modelProviderMapping.contextSize,
			maxOutput: tables.modelProviderMapping.maxOutput,
			streaming: tables.modelProviderMapping.streaming,
			logsCount: tables.modelProviderMapping.logsCount,
			errorsCount: tables.modelProviderMapping.errorsCount,
			clientErrorsCount: tables.modelProviderMapping.clientErrorsCount,
			gatewayErrorsCount: tables.modelProviderMapping.gatewayErrorsCount,
			upstreamErrorsCount: tables.modelProviderMapping.upstreamErrorsCount,
			cachedCount: tables.modelProviderMapping.cachedCount,
			avgTimeToFirstToken: sql<
				number | null
			>`COALESCE(${tables.modelProviderMapping.avgTimeToFirstReasoningToken}, ${tables.modelProviderMapping.avgTimeToFirstToken})`.as(
				"avgTimeToFirstToken",
			),
			updatedAt: tables.modelProviderMapping.updatedAt,
		})
		.from(tables.modelProviderMapping)
		.innerJoin(
			tables.provider,
			eq(tables.provider.id, tables.modelProviderMapping.providerId),
		)
		.where(
			and(
				eq(tables.modelProviderMapping.providerId, providerId),
				eq(tables.modelProviderMapping.modelId, modelId),
				region !== undefined
					? eq(tables.modelProviderMapping.region, region)
					: undefined,
			),
		)
		// Without a region, the region-less root describes the mapping.
		.orderBy(sql`${tables.modelProviderMapping.region} is not null`)
		.limit(1);

	if (mappingRow.length === 0) {
		throw new HTTPException(404, { message: "Mapping not found" });
	}

	const m = mappingRow[0];

	// For windows longer than 24h, aggregate the hourly rollup so long ranges
	// don't scan minute rows (sums are identical either way).
	const hourly = isHourlyWindow(window);
	const { table: mph, bucket: mphTs } = pickMappingHistoryTable(hourly);
	const rangeStart = hourly ? floorToHourStart(startDate) : startDate;
	const [aggRow] = await db
		.select({
			logsCount: sql<number>`COALESCE(SUM(${mph.logsCount}), 0)`.as(
				"logs_count",
			),
			errorsCount: sql<number>`COALESCE(SUM(${mph.errorsCount}), 0)`.as(
				"errors_count",
			),
			clientErrorsCount:
				sql<number>`COALESCE(SUM(${mph.clientErrorsCount}), 0)`.as(
					"client_errors_count",
				),
			gatewayErrorsCount:
				sql<number>`COALESCE(SUM(${mph.gatewayErrorsCount}), 0)`.as(
					"gateway_errors_count",
				),
			upstreamErrorsCount:
				sql<number>`COALESCE(SUM(${mph.upstreamErrorsCount}), 0)`.as(
					"upstream_errors_count",
				),
			completedCount: sql<number>`COALESCE(SUM(${mph.completedCount}), 0)`.as(
				"completed_count",
			),
			lengthLimitCount:
				sql<number>`COALESCE(SUM(${mph.lengthLimitCount}), 0)`.as(
					"length_limit_count",
				),
			contentFilterCount:
				sql<number>`COALESCE(SUM(${mph.contentFilterCount}), 0)`.as(
					"content_filter_count",
				),
			toolCallsCount: sql<number>`COALESCE(SUM(${mph.toolCallsCount}), 0)`.as(
				"tool_calls_count",
			),
			canceledCount: sql<number>`COALESCE(SUM(${mph.canceledCount}), 0)`.as(
				"canceled_count",
			),
			unknownFinishCount:
				sql<number>`COALESCE(SUM(${mph.unknownFinishCount}), 0)`.as(
					"unknown_finish_count",
				),
			cachedCount: sql<number>`COALESCE(SUM(${mph.cachedCount}), 0)`.as(
				"cached_count",
			),
			// Only streamed requests record a time-to-first-token, so the average
			// divides by the sample count, not the request count. Reasoning-token
			// samples take precedence so thinking mappings aren't measured on
			// their (much later) first content token.
			avgTtft: avgEffectiveTtftSql(mph).as("avg_ttft"),
			totalCost:
				sql<number>`COALESCE(SUM(cast(${mph.totalCost} as double precision)), 0)`.as(
					"total_cost",
				),
			...tokenBreakdownSums(mph),
		})
		.from(mph)
		.where(
			and(
				// Without a region the view covers the provider's whole model, as
				// the history chart does.
				region !== undefined
					? eq(mph.modelProviderMappingId, m.id)
					: and(
							eq(mph.providerId, providerId),
							eq(mph.modelId, modelId),
							countMappingHistoryOnce(mph, mphTs),
						),
				gte(mphTs, rangeStart),
				mode === "total" ? undefined : eq(mph.usedMode, mode),
			),
		);

	// The lifetime fallback counters blend every mode, so a narrowed view
	// reports the window's sums only.
	const hasWindowData = mode !== "total" || Number(aggRow?.logsCount ?? 0) > 0;
	// The fallback is derived from the same source as the per-mapping counters
	// (the last hour of credit traffic) instead of reading them, since inactive
	// mappings keep stale ones. Without a region it spans every mapping of the
	// provider and model.
	const minuteHistory = tables.modelProviderMappingHistory;
	const [lifetime] = hasWindowData
		? [m]
		: await db
				.select({
					logsCount: sql<number>`COALESCE(SUM(${minuteHistory.logsCount}), 0)::int`,
					errorsCount: sql<number>`COALESCE(SUM(${minuteHistory.errorsCount}), 0)::int`,
					clientErrorsCount: sql<number>`COALESCE(SUM(${minuteHistory.clientErrorsCount}), 0)::int`,
					gatewayErrorsCount: sql<number>`COALESCE(SUM(${minuteHistory.gatewayErrorsCount}), 0)::int`,
					upstreamErrorsCount: sql<number>`COALESCE(SUM(${minuteHistory.upstreamErrorsCount}), 0)::int`,
					cachedCount: sql<number>`COALESCE(SUM(${minuteHistory.cachedCount}), 0)::int`,
				})
				.from(minuteHistory)
				.where(
					and(
						region !== undefined
							? eq(minuteHistory.modelProviderMappingId, m.id)
							: and(
									eq(minuteHistory.providerId, providerId),
									eq(minuteHistory.modelId, modelId),
									countMappingHistoryOnce(
										minuteHistory,
										minuteHistory.minuteTimestamp,
									),
								),
						eq(minuteHistory.usedMode, "credits"),
						gte(
							minuteHistory.minuteTimestamp,
							new Date(Date.now() - ROLLING_STATS_WINDOW_MS),
						),
					),
				);

	return c.json({
		mapping: {
			id: m.id,
			modelId: m.modelId,
			externalId: m.externalId,
			providerId: m.providerId,
			providerName: m.providerName,
			region: m.region,
			status: m.status,
			inputPrice: m.inputPrice,
			outputPrice: m.outputPrice,
			cachedInputPrice: m.cachedInputPrice,
			cacheWriteInputPrice: m.cacheWriteInputPrice,
			cacheWriteInputPrice1h: m.cacheWriteInputPrice1h,
			imageInputPrice: m.imageInputPrice,
			requestPrice: m.requestPrice,
			contextSize: m.contextSize,
			maxOutput: m.maxOutput,
			streaming: m.streaming,
			logsCount: hasWindowData
				? Number(aggRow?.logsCount ?? 0)
				: lifetime.logsCount,
			errorsCount: hasWindowData
				? Number(aggRow?.errorsCount ?? 0)
				: lifetime.errorsCount,
			clientErrorsCount: hasWindowData
				? Number(aggRow?.clientErrorsCount ?? 0)
				: lifetime.clientErrorsCount,
			gatewayErrorsCount: hasWindowData
				? Number(aggRow?.gatewayErrorsCount ?? 0)
				: lifetime.gatewayErrorsCount,
			upstreamErrorsCount: hasWindowData
				? Number(aggRow?.upstreamErrorsCount ?? 0)
				: lifetime.upstreamErrorsCount,
			completedCount: Number(aggRow?.completedCount ?? 0),
			lengthLimitCount: Number(aggRow?.lengthLimitCount ?? 0),
			contentFilterCount: Number(aggRow?.contentFilterCount ?? 0),
			toolCallsCount: Number(aggRow?.toolCallsCount ?? 0),
			canceledCount: Number(aggRow?.canceledCount ?? 0),
			unknownFinishCount: Number(aggRow?.unknownFinishCount ?? 0),
			cachedCount: hasWindowData
				? Number(aggRow?.cachedCount ?? 0)
				: lifetime.cachedCount,
			avgTimeToFirstToken:
				aggRow?.avgTtft !== undefined && aggRow?.avgTtft !== null
					? Number(aggRow.avgTtft)
					: mode === "total"
						? m.avgTimeToFirstToken
						: null,
			totalCost: Number(aggRow?.totalCost ?? 0),
			...toTokenBreakdown(aggRow),
			updatedAt: m.updatedAt.toISOString(),
		},
	});
});

// --- Cost by model endpoints ---

const costByModelEntrySchema = z.object({
	model: z.string(),
	cost: z.number(),
	requestCount: z.number(),
	totalTokens: z.number(),
	creditsRequestCount: z.number(),
	apiKeysRequestCount: z.number(),
	creditsCost: z.number(),
	apiKeysCost: z.number(),
});

const costByModelResponseSchema = z.object({
	window: tokenWindowSchema,
	models: z.array(costByModelEntrySchema),
	totalCost: z.number(),
	totalRequests: z.number(),
	totalCreditsRequests: z.number(),
	totalApiKeysRequests: z.number(),
	totalCreditsCost: z.number(),
	totalApiKeysCost: z.number(),
});

const costByModelViewSchema = z.enum([
	"mapping",
	"canonical",
	"provider",
	"family",
]);
const organizationCostGroupBySchema = z.enum([
	"model",
	"project",
	"api-key",
	"user",
]);

type CostBreakdownRow = z.infer<typeof costByModelEntrySchema>;

function summarizeCostBreakdown(
	rows: CostBreakdownRow[],
	window: z.infer<typeof tokenWindowSchema>,
) {
	const sorted = [...rows].sort((a, b) => b.cost - a.cost);
	return {
		window,
		models: sorted.slice(0, 20),
		totalCost: sorted.reduce((sum, row) => sum + row.cost, 0),
		totalRequests: sorted.reduce((sum, row) => sum + row.requestCount, 0),
		totalCreditsRequests: sorted.reduce(
			(sum, row) => sum + row.creditsRequestCount,
			0,
		),
		totalApiKeysRequests: sorted.reduce(
			(sum, row) => sum + row.apiKeysRequestCount,
			0,
		),
		totalCreditsCost: sorted.reduce((sum, row) => sum + row.creditsCost, 0),
		totalApiKeysCost: sorted.reduce((sum, row) => sum + row.apiKeysCost, 0),
	};
}

function dimensionLabel(label: string | null, id: string): string {
	return label && label !== id ? `${label} · ${id.slice(-6)}` : id;
}

function apiKeyDimensionColumns(groupBy: "api-key" | "user") {
	return groupBy === "user"
		? {
				id: sql<string>`COALESCE(${tables.user.id}, 'deleted-user')`,
				label: sql<string>`COALESCE(${tables.user.email}, 'Deleted user')`,
			}
		: {
				id: sql<string>`COALESCE(${tables.apiKey.id}, ${tables.apiKeyHourlyStats.apiKeyId})`,
				label: tables.apiKey.description,
			};
}

// Global cost by model
const getGlobalCostByModel = createRoute({
	method: "get",
	path: "/metrics/cost-by-model",
	request: {
		query: z.object({
			window: tokenWindowSchema.default("7d").optional(),
			from: z.string().optional(),
			to: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: costByModelResponseSchema.openapi({}),
				},
			},
			description: "Global cost breakdown by model.",
		},
	},
});

admin.openapi(getGlobalCostByModel, async (c) => {
	const query = c.req.valid("query");
	const window = query.window ?? "7d";

	let startDate: Date;
	let endDate: Date | undefined;
	if (query.from && query.to) {
		startDate = new Date(query.from + "T00:00:00");
		startDate.setUTCHours(0, 0, 0, 0);
		endDate = new Date(query.to + "T00:00:00");
		endDate.setUTCHours(23, 59, 59, 999);
	} else {
		startDate = getTokenWindowStartDate(window);
	}

	const rows = await db
		.select({
			usedModel: projectHourlyModelStats.usedModel,
			cost: sql<number>`SUM(cast(${projectHourlyModelStats.cost} as double precision))`.as(
				"cost",
			),
			requestCount:
				sql<number>`SUM(${projectHourlyModelStats.requestCount})`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC))`.as(
					"total_tokens",
				),
			...modeSplitFields(projectHourlyModelStats),
		})
		.from(projectHourlyModelStats)
		.where(
			endDate
				? and(
						gte(projectHourlyModelStats.hourTimestamp, startDate),
						lte(projectHourlyModelStats.hourTimestamp, endDate),
					)
				: gte(projectHourlyModelStats.hourTimestamp, startDate),
		)
		.groupBy(projectHourlyModelStats.usedModel)
		.orderBy(
			desc(sql`SUM(cast(${projectHourlyModelStats.cost} as double precision))`),
		);

	return c.json(
		summarizeCostBreakdown(
			rows.map((r) => ({
				model: r.usedModel,
				cost: Number(r.cost),
				requestCount: Number(r.requestCount),
				totalTokens: Number(r.totalTokens),
				creditsRequestCount: Number(r.creditsRequestCount),
				apiKeysRequestCount: Number(r.apiKeysRequestCount),
				creditsCost: Number(r.creditsCost),
				apiKeysCost: Number(r.apiKeysCost),
			})),
			window,
		),
	);
});

// Org cost by model
const getOrgCostByModel = createRoute({
	method: "get",
	path: "/organizations/{orgId}/cost-by-model",
	request: {
		params: z.object({ orgId: z.string() }),
		query: z.object({
			window: tokenWindowSchema.default("7d").optional(),
			modelView: costByModelViewSchema.default("mapping").optional(),
			groupBy: organizationCostGroupBySchema.default("model").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: costByModelResponseSchema.openapi({}),
				},
			},
			description:
				"Organization cost breakdown by model, project, API key, or user.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

admin.openapi(getOrgCostByModel, async (c) => {
	const { orgId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "7d";
	const modelView = query.modelView ?? "mapping";
	const groupBy = query.groupBy ?? "model";
	const startDate = getTokenWindowStartDate(window);

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	const projectIds = await db
		.select({ id: tables.project.id })
		.from(tables.project)
		.where(eq(tables.project.organizationId, orgId));

	const ids = projectIds.map((p) => p.id);

	if (ids.length === 0) {
		return c.json({
			window,
			models: [],
			totalCost: 0,
			totalRequests: 0,
			totalCreditsRequests: 0,
			totalApiKeysRequests: 0,
			totalCreditsCost: 0,
			totalApiKeysCost: 0,
		});
	}

	if (groupBy === "project") {
		const rows = await db
			.select({
				id: projectHourlyStats.projectId,
				label: tables.project.name,
				cost: sql<number>`SUM(cast(${projectHourlyStats.cost} as double precision))`.as(
					"cost",
				),
				requestCount: sql<number>`SUM(${projectHourlyStats.requestCount})`.as(
					"request_count",
				),
				totalTokens:
					sql<number>`SUM(CAST(${projectHourlyStats.totalTokens} AS NUMERIC))`.as(
						"total_tokens",
					),
				...modeSplitFields(projectHourlyStats),
			})
			.from(projectHourlyStats)
			.innerJoin(
				tables.project,
				eq(tables.project.id, projectHourlyStats.projectId),
			)
			.where(
				and(
					inArray(projectHourlyStats.projectId, ids),
					gte(projectHourlyStats.hourTimestamp, startDate),
				),
			)
			.groupBy(projectHourlyStats.projectId, tables.project.name);

		return c.json(
			summarizeCostBreakdown(
				rows.map((row) => ({
					model: dimensionLabel(row.label, row.id),
					cost: Number(row.cost),
					requestCount: Number(row.requestCount),
					totalTokens: Number(row.totalTokens),
					creditsRequestCount: Number(row.creditsRequestCount),
					apiKeysRequestCount: Number(row.apiKeysRequestCount),
					creditsCost: Number(row.creditsCost),
					apiKeysCost: Number(row.apiKeysCost),
				})),
				window,
			),
		);
	}

	if (groupBy === "api-key" || groupBy === "user") {
		const dimension = apiKeyDimensionColumns(groupBy);
		const rows = await db
			.select({
				id: dimension.id,
				label: dimension.label,
				cost: sql<number>`SUM(cast(${tables.apiKeyHourlyStats.cost} as double precision))`.as(
					"cost",
				),
				requestCount:
					sql<number>`SUM(${tables.apiKeyHourlyStats.requestCount})`.as(
						"request_count",
					),
				totalTokens:
					sql<number>`SUM(CAST(${tables.apiKeyHourlyStats.totalTokens} AS NUMERIC))`.as(
						"total_tokens",
					),
				...modeSplitFields(tables.apiKeyHourlyStats),
			})
			.from(tables.apiKeyHourlyStats)
			.leftJoin(
				tables.apiKey,
				eq(tables.apiKey.id, tables.apiKeyHourlyStats.apiKeyId),
			)
			.leftJoin(tables.user, eq(tables.user.id, tables.apiKey.createdBy))
			.where(
				and(
					inArray(tables.apiKeyHourlyStats.projectId, ids),
					gte(tables.apiKeyHourlyStats.hourTimestamp, startDate),
				),
			)
			.groupBy(dimension.id, dimension.label);

		return c.json(
			summarizeCostBreakdown(
				rows.map((row) => ({
					model:
						groupBy === "user"
							? (row.label ?? "Deleted user")
							: dimensionLabel(row.label, row.id),
					cost: Number(row.cost),
					requestCount: Number(row.requestCount),
					totalTokens: Number(row.totalTokens),
					creditsRequestCount: Number(row.creditsRequestCount),
					apiKeysRequestCount: Number(row.apiKeysRequestCount),
					creditsCost: Number(row.creditsCost),
					apiKeysCost: Number(row.apiKeysCost),
				})),
				window,
			),
		);
	}

	const rows = await db
		.select({
			usedModel: projectHourlyModelStats.usedModel,
			usedProvider: projectHourlyModelStats.usedProvider,
			cost: sql<number>`SUM(cast(${projectHourlyModelStats.cost} as double precision))`.as(
				"cost",
			),
			requestCount:
				sql<number>`SUM(${projectHourlyModelStats.requestCount})`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC))`.as(
					"total_tokens",
				),
			...modeSplitFields(projectHourlyModelStats),
		})
		.from(projectHourlyModelStats)
		.where(
			and(
				inArray(projectHourlyModelStats.projectId, ids),
				gte(projectHourlyModelStats.hourTimestamp, startDate),
			),
		)
		.groupBy(
			projectHourlyModelStats.usedModel,
			projectHourlyModelStats.usedProvider,
		);

	const byModel = new Map<string, CostBreakdownRow>();
	for (const row of rows) {
		const model = modelBreakdownKey(row.usedModel, row.usedProvider, modelView);
		const current = byModel.get(model) ?? {
			model,
			cost: 0,
			requestCount: 0,
			totalTokens: 0,
			creditsRequestCount: 0,
			apiKeysRequestCount: 0,
			creditsCost: 0,
			apiKeysCost: 0,
		};
		current.cost += Number(row.cost);
		current.requestCount += Number(row.requestCount);
		current.totalTokens += Number(row.totalTokens);
		current.creditsRequestCount += Number(row.creditsRequestCount);
		current.apiKeysRequestCount += Number(row.apiKeysRequestCount);
		current.creditsCost += Number(row.creditsCost);
		current.apiKeysCost += Number(row.apiKeysCost);
		byModel.set(model, current);
	}

	return c.json(summarizeCostBreakdown([...byModel.values()], window));
});

// --- Cost by model time-series endpoints ---

const projectCostTimeseriesGroupBySchema = z.enum([
	"model",
	"source",
	"api-key",
	"user",
]);

const organizationCostTimeseriesGroupBySchema = z.enum([
	"model",
	"project",
	"api-key",
	"user",
]);

const TOP_TIMESERIES_SERIES = 10;

const costByModelTimeseriesBucketSchema = z.object({
	model: z.string(),
	cost: z.number(),
	requestCount: z.number(),
	totalTokens: z.number(),
	creditsRequestCount: z.number(),
	apiKeysRequestCount: z.number(),
	creditsCost: z.number(),
	apiKeysCost: z.number(),
});

const costByModelTimeseriesPointSchema = z.object({
	timestamp: z.string(),
	entries: z.array(costByModelTimeseriesBucketSchema),
});

const costTimeseriesBucketSchema = z.enum(["hour", "day"]);

const costByModelTimeseriesResponseSchema = z.object({
	window: tokenWindowSchema,
	bucket: costTimeseriesBucketSchema,
	modelView: costByModelViewSchema,
	groupBy: z.enum(["model", "source", "project", "api-key", "user"]),
	models: z.array(z.string()),
	data: z.array(costByModelTimeseriesPointSchema),
});

function formatBucketTimestamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}Z`;
}

function truncateToBucket(date: Date, unit: "hour" | "day"): Date {
	const truncated = new Date(date);
	truncated.setUTCMilliseconds(0);
	truncated.setUTCSeconds(0);
	truncated.setUTCMinutes(0);
	if (unit === "day") {
		truncated.setUTCHours(0);
	}
	return truncated;
}

function generateBucketTimestamps(
	start: Date,
	end: Date,
	unit: "hour" | "day",
): string[] {
	const buckets: string[] = [];
	const stepMs = unit === "hour" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
	const startBucket = truncateToBucket(start, unit);
	const endBucket = truncateToBucket(end, unit);
	for (let t = startBucket.getTime(); t <= endBucket.getTime(); t += stepMs) {
		buckets.push(formatBucketTimestamp(new Date(t)));
	}
	return buckets;
}

const getOrgCostByModelTimeseries = createRoute({
	method: "get",
	path: "/organizations/{orgId}/cost-by-model-timeseries",
	request: {
		params: z.object({ orgId: z.string() }),
		query: z.object({
			window: tokenWindowSchema.default("7d").optional(),
			modelView: costByModelViewSchema.default("mapping").optional(),
			groupBy: organizationCostTimeseriesGroupBySchema
				.default("model")
				.optional(),
			bucket: costTimeseriesBucketSchema.optional(),
			...organizationTimeseriesQuery,
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: costByModelTimeseriesResponseSchema
						.extend({ timeseries: organizationTimeseriesSchema.optional() })
						.openapi({}),
				},
			},
			description:
				"Organization cost breakdown by model, project, API key, or user over time.",
		},
		404: {
			description: "Organization not found.",
		},
	},
});

admin.openapi(getOrgCostByModelTimeseries, async (c) => {
	const { orgId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "7d";
	const modelView = query.modelView ?? "mapping";
	const groupBy = query.groupBy ?? "model";
	const startDate = getTokenWindowStartDate(window);
	const bucketUnit = query.bucket ?? getBucketUnitForWindow(window);

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	const projectIds = await db
		.select({ id: tables.project.id })
		.from(tables.project)
		.where(eq(tables.project.organizationId, orgId));

	const ids = projectIds.map((p) => p.id);

	if (query.includeTimeseries === "true" || query.model || query.apiKeyId) {
		const timeseries = await getOrganizationTimeseries({
			projectIds: ids,
			startDate,
			endDate: new Date(),
			bucket: bucketUnit,
			groupBy: groupBy === "api-key" ? "apiKey" : groupBy,
			modelView,
			model: query.model,
			apiKeyId: query.apiKeyId,
			rankBy: query.rankBy,
			mode: query.mode,
		});
		return c.json({
			window,
			bucket: bucketUnit,
			modelView,
			groupBy,
			models: timeseries.series.map((s) => s.label),
			data: timeseries.points.map((p) => ({
				timestamp: p.timestamp,
				entries: p.entries.map((e) => ({ ...e, model: e.label })),
			})),
			timeseries,
		});
	}

	if (ids.length === 0) {
		return c.json({
			window,
			bucket: bucketUnit,
			modelView,
			groupBy,
			models: [],
			data: [],
		});
	}

	const result =
		groupBy === "project"
			? await buildCostByProjectTimeseries({
					bucketUnit,
					startDate,
					projectIds: ids,
				})
			: groupBy === "api-key" || groupBy === "user"
				? await buildCostByApiKeyDimensionTimeseries({
						bucketUnit,
						startDate,
						projectIds: ids,
						groupBy,
					})
				: await buildCostByModelTimeseries({
						modelView,
						bucketUnit,
						startDate,
						baseFilter: and(
							inArray(projectHourlyModelStats.projectId, ids),
							gte(projectHourlyModelStats.hourTimestamp, startDate),
						),
					});

	return c.json({
		window,
		bucket: bucketUnit,
		modelView,
		groupBy,
		models: result.models,
		data: result.data,
	});
});

const getProjectCostByModelTimeseries = createRoute({
	method: "get",
	path: "/organizations/{orgId}/projects/{projectId}/cost-by-model-timeseries",
	request: {
		params: z.object({ orgId: z.string(), projectId: z.string() }),
		query: z.object({
			window: tokenWindowSchema.default("7d").optional(),
			modelView: costByModelViewSchema.default("mapping").optional(),
			groupBy: projectCostTimeseriesGroupBySchema.default("model").optional(),
			bucket: costTimeseriesBucketSchema.optional(),
			...organizationTimeseriesQuery,
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: costByModelTimeseriesResponseSchema
						.extend({ timeseries: organizationTimeseriesSchema.optional() })
						.openapi({}),
				},
			},
			description:
				"Project cost breakdown by model, source, API key, or user over time.",
		},
		404: {
			description: "Project not found.",
		},
	},
});

admin.openapi(getProjectCostByModelTimeseries, async (c) => {
	const { orgId, projectId } = c.req.valid("param");
	const query = c.req.valid("query");
	const window = query.window ?? "7d";
	const modelView = query.modelView ?? "mapping";
	const groupBy = query.groupBy ?? "model";
	const startDate = getTokenWindowStartDate(window);
	const bucketUnit = query.bucket ?? getBucketUnitForWindow(window);

	const project = await db.query.project.findFirst({
		where: {
			id: { eq: projectId },
			organizationId: { eq: orgId },
		},
	});

	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}

	if (
		groupBy !== "source" &&
		(query.includeTimeseries === "true" || query.model || query.apiKeyId)
	) {
		const timeseries = await getOrganizationTimeseries({
			projectIds: [projectId],
			startDate,
			endDate: new Date(),
			bucket: bucketUnit,
			groupBy: groupBy === "api-key" ? "apiKey" : groupBy,
			modelView,
			model: query.model,
			apiKeyId: query.apiKeyId,
			rankBy: query.rankBy,
			mode: query.mode,
		});
		return c.json({
			window,
			bucket: bucketUnit,
			modelView,
			groupBy,
			models: timeseries.series.map((s) => s.label),
			data: timeseries.points.map((p) => ({
				timestamp: p.timestamp,
				entries: p.entries.map((e) => ({ ...e, model: e.label })),
			})),
			timeseries,
		});
	}

	const result =
		groupBy === "api-key" || groupBy === "user"
			? await buildCostByApiKeyDimensionTimeseries({
					bucketUnit,
					startDate,
					projectIds: [projectId],
					groupBy,
				})
			: groupBy === "source"
				? await buildCostBySourceTimeseries({
						bucketUnit,
						startDate,
						baseFilter: and(
							eq(projectHourlySourceStats.projectId, projectId),
							gte(projectHourlySourceStats.hourTimestamp, startDate),
						),
					})
				: await buildCostByModelTimeseries({
						modelView,
						bucketUnit,
						startDate,
						baseFilter: and(
							eq(projectHourlyModelStats.projectId, projectId),
							gte(projectHourlyModelStats.hourTimestamp, startDate),
						),
					});

	return c.json({
		window,
		bucket: bucketUnit,
		modelView,
		groupBy,
		models: result.models,
		data: result.data,
	});
});

async function buildCostByProjectTimeseries({
	bucketUnit,
	startDate,
	projectIds,
}: {
	bucketUnit: "hour" | "day";
	startDate: Date;
	projectIds: string[];
}): Promise<{
	models: string[];
	data: z.infer<typeof costByModelTimeseriesPointSchema>[];
}> {
	const totals = await db
		.select({
			id: projectHourlyStats.projectId,
			label: tables.project.name,
			cost: sql<number>`SUM(cast(${projectHourlyStats.cost} as double precision))`.as(
				"cost",
			),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(tables.project.id, projectHourlyStats.projectId),
		)
		.where(
			and(
				inArray(projectHourlyStats.projectId, projectIds),
				gte(projectHourlyStats.hourTimestamp, startDate),
			),
		)
		.groupBy(projectHourlyStats.projectId, tables.project.name);

	const top = [...totals]
		.sort((a, b) => Number(b.cost) - Number(a.cost))
		.slice(0, TOP_TIMESERIES_SERIES)
		.map((row) => ({
			id: row.id,
			label: dimensionLabel(row.label, row.id),
		}));
	if (top.length === 0) {
		return { models: [], data: [] };
	}

	const labels = new Map(top.map((item) => [item.id, item.label]));
	const topIds = top.map((item) => item.id);
	const bucketExpr = sql<string>`to_char(date_trunc(${sql.raw(`'${bucketUnit}'`)}, ${projectHourlyStats.hourTimestamp}), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
	const rows = await db
		.select({
			bucket: bucketExpr.as("bucket"),
			id: projectHourlyStats.projectId,
			cost: sql<number>`SUM(cast(${projectHourlyStats.cost} as double precision))`.as(
				"cost",
			),
			requestCount: sql<number>`SUM(${projectHourlyStats.requestCount})`.as(
				"request_count",
			),
			totalTokens:
				sql<number>`SUM(CAST(${projectHourlyStats.totalTokens} AS NUMERIC))`.as(
					"total_tokens",
				),
			...modeSplitFields(projectHourlyStats),
		})
		.from(projectHourlyStats)
		.where(
			and(
				inArray(projectHourlyStats.projectId, topIds),
				gte(projectHourlyStats.hourTimestamp, startDate),
			),
		)
		.groupBy(bucketExpr, projectHourlyStats.projectId)
		.orderBy(asc(bucketExpr));

	return {
		models: top.map((item) => item.label),
		data: assembleCostTimeseriesPoints({
			allBuckets: generateBucketTimestamps(startDate, new Date(), bucketUnit),
			rows: rows.map((row) => ({
				bucket: row.bucket,
				key: labels.get(row.id) ?? row.id,
				cost: Number(row.cost),
				requestCount: Number(row.requestCount),
				totalTokens: Number(row.totalTokens),
				creditsRequestCount: Number(row.creditsRequestCount),
				apiKeysRequestCount: Number(row.apiKeysRequestCount),
				creditsCost: Number(row.creditsCost),
				apiKeysCost: Number(row.apiKeysCost),
			})),
		}),
	};
}

async function buildCostByApiKeyDimensionTimeseries({
	bucketUnit,
	startDate,
	projectIds,
	groupBy,
}: {
	bucketUnit: "hour" | "day";
	startDate: Date;
	projectIds: string[];
	groupBy: "api-key" | "user";
}): Promise<{
	models: string[];
	data: z.infer<typeof costByModelTimeseriesPointSchema>[];
}> {
	const dimension = apiKeyDimensionColumns(groupBy);
	const baseFilter = and(
		inArray(tables.apiKeyHourlyStats.projectId, projectIds),
		gte(tables.apiKeyHourlyStats.hourTimestamp, startDate),
	);
	const totals = await db
		.select({
			id: dimension.id,
			label: dimension.label,
			cost: sql<number>`SUM(cast(${tables.apiKeyHourlyStats.cost} as double precision))`.as(
				"cost",
			),
		})
		.from(tables.apiKeyHourlyStats)
		.leftJoin(
			tables.apiKey,
			eq(tables.apiKey.id, tables.apiKeyHourlyStats.apiKeyId),
		)
		.leftJoin(tables.user, eq(tables.user.id, tables.apiKey.createdBy))
		.where(baseFilter)
		.groupBy(dimension.id, dimension.label);

	const top = [...totals]
		.sort((a, b) => Number(b.cost) - Number(a.cost))
		.slice(0, TOP_TIMESERIES_SERIES)
		.map((row) => ({
			id: row.id,
			label:
				groupBy === "user"
					? (row.label ?? "Deleted user")
					: dimensionLabel(row.label, row.id),
		}));
	if (top.length === 0) {
		return { models: [], data: [] };
	}

	const labels = new Map(top.map((item) => [item.id, item.label]));
	const topIds = top.map((item) => item.id);
	const bucketExpr = sql<string>`to_char(date_trunc(${sql.raw(`'${bucketUnit}'`)}, ${tables.apiKeyHourlyStats.hourTimestamp}), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
	const rows = await db
		.select({
			bucket: bucketExpr.as("bucket"),
			id: dimension.id,
			cost: sql<number>`SUM(cast(${tables.apiKeyHourlyStats.cost} as double precision))`.as(
				"cost",
			),
			requestCount:
				sql<number>`SUM(${tables.apiKeyHourlyStats.requestCount})`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`SUM(CAST(${tables.apiKeyHourlyStats.totalTokens} AS NUMERIC))`.as(
					"total_tokens",
				),
			...modeSplitFields(tables.apiKeyHourlyStats),
		})
		.from(tables.apiKeyHourlyStats)
		.leftJoin(
			tables.apiKey,
			eq(tables.apiKey.id, tables.apiKeyHourlyStats.apiKeyId),
		)
		.leftJoin(tables.user, eq(tables.user.id, tables.apiKey.createdBy))
		.where(and(baseFilter, inArray(dimension.id, topIds)))
		.groupBy(bucketExpr, dimension.id)
		.orderBy(asc(bucketExpr));

	return {
		models: top.map((item) => item.label),
		data: assembleCostTimeseriesPoints({
			allBuckets: generateBucketTimestamps(startDate, new Date(), bucketUnit),
			rows: rows.map((row) => ({
				bucket: row.bucket,
				key: labels.get(row.id) ?? row.id,
				cost: Number(row.cost),
				requestCount: Number(row.requestCount),
				totalTokens: Number(row.totalTokens),
				creditsRequestCount: Number(row.creditsRequestCount),
				apiKeysRequestCount: Number(row.apiKeysRequestCount),
				creditsCost: Number(row.creditsCost),
				apiKeysCost: Number(row.apiKeysCost),
			})),
		}),
	};
}

async function buildCostByModelTimeseries({
	modelView,
	bucketUnit,
	startDate,
	baseFilter,
}: {
	modelView: z.infer<typeof costByModelViewSchema>;
	bucketUnit: "hour" | "day";
	startDate: Date;
	baseFilter: ReturnType<typeof and>;
}): Promise<{
	models: string[];
	data: z.infer<typeof costByModelTimeseriesPointSchema>[];
}> {
	const dimension = modelBreakdownSql(projectHourlyModelStats, modelView);
	const modelTotals = await db
		.select({
			key: dimension,
			cost: sql<number>`SUM(cast(${projectHourlyModelStats.cost} as double precision))`,
		})
		.from(projectHourlyModelStats)
		.where(baseFilter)
		.groupBy(sql`1`);
	const topKeys = modelTotals
		.sort(
			(a, b) => Number(b.cost) - Number(a.cost) || a.key.localeCompare(b.key),
		)
		.slice(0, TOP_TIMESERIES_SERIES)
		.map((row) => row.key);
	if (!topKeys.length) {
		return { models: [], data: [] };
	}
	const allBuckets = generateBucketTimestamps(
		startDate,
		new Date(),
		bucketUnit,
	);
	const bucketExpr = sql<string>`to_char(date_trunc(${bucketUnit}, ${projectHourlyModelStats.hourTimestamp}), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
	const rows = await db
		.select({
			bucket: bucketExpr.as("bucket"),
			key: dimension,
			cost: sql<number>`SUM(cast(${projectHourlyModelStats.cost} as double precision))`,
			requestCount: sql<number>`SUM(${projectHourlyModelStats.requestCount})`,
			totalTokens: sql<number>`SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC))`,
			...modeSplitFields(projectHourlyModelStats),
		})
		.from(projectHourlyModelStats)
		.where(and(baseFilter, inArray(dimension, topKeys)))
		.groupBy(sql`1, 2`)
		.orderBy(sql`1`);
	return {
		models: topKeys,
		data: assembleCostTimeseriesPoints({
			allBuckets,
			rows: rows.map((row) => ({
				bucket: row.bucket,
				key: row.key,
				cost: Number(row.cost),
				requestCount: Number(row.requestCount),
				totalTokens: Number(row.totalTokens),
				creditsRequestCount: Number(row.creditsRequestCount),
				apiKeysRequestCount: Number(row.apiKeysRequestCount),
				creditsCost: Number(row.creditsCost),
				apiKeysCost: Number(row.apiKeysCost),
			})),
		}),
	};
}

async function buildCostBySourceTimeseries({
	bucketUnit,
	startDate,
	baseFilter,
}: {
	bucketUnit: "hour" | "day";
	startDate: Date;
	baseFilter: ReturnType<typeof and>;
}): Promise<{
	models: string[];
	data: z.infer<typeof costByModelTimeseriesPointSchema>[];
}> {
	const sourceTotals = await db
		.select({
			source: projectHourlySourceStats.source,
			cost: sql<number>`SUM(cast(${projectHourlySourceStats.cost} as double precision))`.as(
				"cost",
			),
		})
		.from(projectHourlySourceStats)
		.where(baseFilter)
		.groupBy(projectHourlySourceStats.source);

	const topKeys = [...sourceTotals]
		.sort((a, b) => Number(b.cost) - Number(a.cost))
		.slice(0, TOP_TIMESERIES_SERIES)
		.map((row) => row.source);

	if (topKeys.length === 0) {
		return { models: [], data: [] };
	}

	const allBuckets = generateBucketTimestamps(
		startDate,
		new Date(),
		bucketUnit,
	);

	const bucketExpr = sql<string>`to_char(date_trunc(${sql.raw(`'${bucketUnit}'`)}, ${projectHourlySourceStats.hourTimestamp}), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

	const rows = await db
		.select({
			bucket: bucketExpr.as("bucket"),
			source: projectHourlySourceStats.source,
			cost: sql<number>`SUM(cast(${projectHourlySourceStats.cost} as double precision))`.as(
				"cost",
			),
			requestCount:
				sql<number>`SUM(${projectHourlySourceStats.requestCount})`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`SUM(CAST(${projectHourlySourceStats.totalTokens} AS NUMERIC))`.as(
					"total_tokens",
				),
			...modeSplitFields(projectHourlySourceStats),
		})
		.from(projectHourlySourceStats)
		.where(and(baseFilter, inArray(projectHourlySourceStats.source, topKeys)))
		.groupBy(bucketExpr, projectHourlySourceStats.source)
		.orderBy(asc(bucketExpr));

	return {
		models: topKeys,
		data: assembleCostTimeseriesPoints({
			allBuckets,
			rows: rows.map((row) => ({
				bucket: row.bucket,
				key: row.source,
				cost: Number(row.cost),
				requestCount: Number(row.requestCount),
				totalTokens: Number(row.totalTokens),
				creditsRequestCount: Number(row.creditsRequestCount),
				apiKeysRequestCount: Number(row.apiKeysRequestCount),
				creditsCost: Number(row.creditsCost),
				apiKeysCost: Number(row.apiKeysCost),
			})),
		}),
	};
}

function assembleCostTimeseriesPoints({
	allBuckets,
	rows,
}: {
	allBuckets: string[];
	rows: {
		bucket: string;
		key: string;
		cost: number;
		requestCount: number;
		totalTokens: number;
		creditsRequestCount: number;
		apiKeysRequestCount: number;
		creditsCost: number;
		apiKeysCost: number;
	}[];
}): z.infer<typeof costByModelTimeseriesPointSchema>[] {
	const bucketMap = new Map<
		string,
		Map<
			string,
			{
				cost: number;
				requestCount: number;
				totalTokens: number;
				creditsRequestCount: number;
				apiKeysRequestCount: number;
				creditsCost: number;
				apiKeysCost: number;
			}
		>
	>();

	for (const row of rows) {
		const entry = bucketMap.get(row.bucket) ?? new Map();
		const existing = entry.get(row.key) ?? {
			cost: 0,
			requestCount: 0,
			totalTokens: 0,
			creditsRequestCount: 0,
			apiKeysRequestCount: 0,
			creditsCost: 0,
			apiKeysCost: 0,
		};
		existing.cost += row.cost;
		existing.requestCount += row.requestCount;
		existing.totalTokens += row.totalTokens;
		existing.creditsRequestCount += row.creditsRequestCount;
		existing.apiKeysRequestCount += row.apiKeysRequestCount;
		existing.creditsCost += row.creditsCost;
		existing.apiKeysCost += row.apiKeysCost;
		entry.set(row.key, existing);
		bucketMap.set(row.bucket, entry);
	}

	return allBuckets.map((timestamp) => ({
		timestamp,
		entries: Array.from(bucketMap.get(timestamp)?.entries() ?? []).map(
			([model, v]) => ({
				model,
				cost: v.cost,
				requestCount: v.requestCount,
				totalTokens: v.totalTokens,
				creditsRequestCount: v.creditsRequestCount,
				apiKeysRequestCount: v.apiKeysRequestCount,
				creditsCost: v.creditsCost,
				apiKeysCost: v.apiKeysCost,
			}),
		),
	}));
}

// --- Project Model-Provider Stats ---

const projectModelProviderStatsEntrySchema = z.object({
	modelId: z.string(),
	providerId: z.string(),
	providerName: z.string(),
	logsCount: z.number(),
	errorsCount: z.number(),
	clientErrorsCount: z.number(),
	gatewayErrorsCount: z.number(),
	upstreamErrorsCount: z.number(),
	cachedCount: z.number(),
	cost: z.number(),
	totalTokens: z.number(),
	creditsRequestCount: z.number(),
	apiKeysRequestCount: z.number(),
	creditsCost: z.number(),
	apiKeysCost: z.number(),
	...tokenBreakdownShape,
});

const projectModelProviderStatsResponseSchema = z.object({
	mappings: z.array(projectModelProviderStatsEntrySchema),
	total: z.number(),
	totalRequests: z.number(),
	totalTokens: z.number(),
	totalCost: z.number(),
	...tokenBreakdownShape,
});

const getProjectModelProviderStats = createRoute({
	method: "get",
	path: "/organizations/{orgId}/projects/{projectId}/model-provider-stats",
	request: {
		params: z.object({ orgId: z.string(), projectId: z.string() }),
		query: z.object({
			search: z.string().optional(),
			sortBy: z
				.enum(["logsCount", "errorsCount", "cost", "modelId", "providerId"])
				.optional(),
			sortOrder: z.enum(["asc", "desc"]).optional(),
			limit: z.coerce.number().optional(),
			offset: z.coerce.number().optional(),
			from: z.string().optional(),
			to: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: projectModelProviderStatsResponseSchema.openapi({}),
				},
			},
			description: "Project model-provider stats.",
		},
	},
});

admin.openapi(getProjectModelProviderStats, async (c) => {
	const { projectId } = c.req.valid("param");
	const query = c.req.valid("query");
	const sortBy = query.sortBy ?? "logsCount";
	const sortOrder = query.sortOrder ?? "desc";
	const limit = query.limit ?? 100;
	const offset = query.offset ?? 0;
	const search = query.search ?? "";
	const { from, to } = query;

	let startDate: Date;
	let endDate: Date | undefined;
	if (from && to) {
		if (from.includes("T") || from.includes("Z")) {
			startDate = new Date(from);
			endDate = new Date(to);
		} else {
			startDate = new Date(from + "T00:00:00");
			startDate.setUTCHours(0, 0, 0, 0);
			endDate = new Date(to + "T00:00:00");
			endDate.setUTCHours(23, 59, 59, 999);
		}
	} else {
		const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
		startDate = new Date(Date.now() - sevenDaysMs);
	}

	const searchClause = search
		? or(
				sql`${projectHourlyModelStats.usedModel} ILIKE ${"%" + search + "%"}`,
				sql`${projectHourlyModelStats.usedProvider} ILIKE ${"%" + search + "%"}`,
			)
		: undefined;

	const whereConditions = and(
		eq(projectHourlyModelStats.projectId, projectId),
		gte(projectHourlyModelStats.hourTimestamp, startDate),
		endDate ? lte(projectHourlyModelStats.hourTimestamp, endDate) : undefined,
		searchClause,
	);

	const logsCountExpr =
		sql<number>`COALESCE(SUM(${projectHourlyModelStats.requestCount}), 0)`.as(
			"logs_count",
		);
	const errorsCountSql = sql<number>`COALESCE(SUM(${projectHourlyModelStats.errorCount}), 0)`;
	const errorsCountExpr = errorsCountSql.as("errors_count");
	const clientErrorsCountSql = sql<number>`COALESCE(SUM(${projectHourlyModelStats.clientErrorCount}), 0)`;
	const clientErrorsCountExpr = clientErrorsCountSql.as("client_errors_count");
	const gatewayErrorsCountSql = sql<number>`COALESCE(SUM(${projectHourlyModelStats.gatewayErrorCount}), 0)`;
	const gatewayErrorsCountExpr = gatewayErrorsCountSql.as(
		"gateway_errors_count",
	);
	const upstreamErrorsCountSql = sql<number>`COALESCE(SUM(${projectHourlyModelStats.upstreamErrorCount}), 0)`;
	const upstreamErrorsCountExpr = upstreamErrorsCountSql.as(
		"upstream_errors_count",
	);
	const cachedCountExpr =
		sql<number>`COALESCE(SUM(${projectHourlyModelStats.cacheCount}), 0)`.as(
			"cached_count",
		);
	const costExpr =
		sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`.as(
			"cost",
		);
	const totalTokensExpr =
		sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC)), 0)`.as(
			"total_tokens",
		);

	const breakdownFields = {
		inputTokens:
			sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.inputTokens} AS NUMERIC)), 0)`.as(
				"input_tokens",
			),
		cachedTokens:
			sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.cachedTokens} AS NUMERIC)), 0)`.as(
				"cached_tokens",
			),
		cacheWriteTokens:
			sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.cacheWriteTokens} AS NUMERIC)), 0)`.as(
				"cache_write_tokens",
			),
		outputTokens:
			sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.outputTokens} AS NUMERIC)), 0)`.as(
				"output_tokens",
			),
		inputCost:
			sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.inputCost} as double precision)), 0)`.as(
				"input_cost",
			),
		cachedInputCost:
			sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cachedInputCost} as double precision)), 0)`.as(
				"cached_input_cost",
			),
		cacheWriteInputCost:
			sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cacheWriteInputCost} as double precision)), 0)`.as(
				"cache_write_input_cost",
			),
		outputCost:
			sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.outputCost} as double precision)), 0)`.as(
				"output_cost",
			),
	};

	const sortColumn = (() => {
		switch (sortBy) {
			case "logsCount":
				return logsCountExpr;
			case "errorsCount":
				return sql`${gatewayErrorsCountSql} + ${upstreamErrorsCountSql}`;
			case "cost":
				return costExpr;
			case "modelId":
				return projectHourlyModelStats.usedModel;
			case "providerId":
				return projectHourlyModelStats.usedProvider;
			default:
				return logsCountExpr;
		}
	})();

	const rowsQuery = db
		.select({
			usedModel: projectHourlyModelStats.usedModel,
			usedProvider: projectHourlyModelStats.usedProvider,
			logsCount: logsCountExpr,
			errorsCount: errorsCountExpr,
			clientErrorsCount: clientErrorsCountExpr,
			gatewayErrorsCount: gatewayErrorsCountExpr,
			upstreamErrorsCount: upstreamErrorsCountExpr,
			cachedCount: cachedCountExpr,
			cost: costExpr,
			totalTokens: totalTokensExpr,
			...modeSplitFields(projectHourlyModelStats),
			...breakdownFields,
		})
		.from(projectHourlyModelStats)
		.where(whereConditions)
		.groupBy(
			projectHourlyModelStats.usedModel,
			projectHourlyModelStats.usedProvider,
		)
		.orderBy(
			sortOrder === "asc" ? asc(sortColumn) : desc(sortColumn),
			asc(projectHourlyModelStats.usedModel),
			asc(projectHourlyModelStats.usedProvider),
		)
		.limit(limit)
		.offset(offset);

	const totalsQuery = db
		.select({
			total: sql<number>`COUNT(DISTINCT (${projectHourlyModelStats.usedModel}, ${projectHourlyModelStats.usedProvider}))`,
			logsCount: logsCountExpr,
			cost: costExpr,
			totalTokens: totalTokensExpr,
			...breakdownFields,
		})
		.from(projectHourlyModelStats)
		.where(whereConditions);

	const [rows, [totalsRow]] = await Promise.all([rowsQuery, totalsQuery]);

	const providerIds = [...new Set(rows.map((r) => r.usedProvider))];
	const providerRows =
		providerIds.length > 0
			? await db.query.provider.findMany({
					where: { id: { in: providerIds } },
					columns: { id: true, name: true },
				})
			: [];
	const providerNameMap = new Map(providerRows.map((p) => [p.id, p.name]));

	const totalRequests = Number(totalsRow?.logsCount ?? 0);
	const totalTokens = Number(totalsRow?.totalTokens ?? 0);
	const totalCost = Number(totalsRow?.cost ?? 0);
	const totalBreakdown = toTokenBreakdown(totalsRow);

	return c.json({
		mappings: rows.map((r) => ({
			modelId: r.usedModel,
			providerId: r.usedProvider,
			providerName: providerNameMap.get(r.usedProvider) ?? r.usedProvider,
			logsCount: Number(r.logsCount),
			errorsCount: Number(r.errorsCount),
			clientErrorsCount: Number(r.clientErrorsCount),
			gatewayErrorsCount: Number(r.gatewayErrorsCount),
			upstreamErrorsCount: Number(r.upstreamErrorsCount),
			cachedCount: Number(r.cachedCount),
			cost: Number(r.cost),
			totalTokens: Number(r.totalTokens),
			creditsRequestCount: Number(r.creditsRequestCount),
			apiKeysRequestCount: Number(r.apiKeysRequestCount),
			creditsCost: Number(r.creditsCost),
			apiKeysCost: Number(r.apiKeysCost),
			...toTokenBreakdown(r),
		})),
		total: Number(totalsRow?.total ?? 0),
		totalRequests,
		totalTokens,
		totalCost,
		...totalBreakdown,
	});
});

// --- Model-Provider Mappings list ---

const modelProviderMappingEntrySchema = z.object({
	id: z.string(),
	modelId: z.string(),
	externalId: z.string(),
	region: z.string().nullable(),
	providerId: z.string(),
	providerName: z.string(),
	status: z.string(),
	logsCount: z.number(),
	errorsCount: z.number(),
	clientErrorsCount: z.number(),
	gatewayErrorsCount: z.number(),
	upstreamErrorsCount: z.number(),
	cachedCount: z.number(),
	cost: z.number(),
	avgTimeToFirstToken: z.number().nullable(),
	throughput: z.number().nullable(),
	...tokenBreakdownShape,
	updatedAt: z.string(),
});

const modelProviderMappingsListSchema = z.object({
	mappings: z.array(modelProviderMappingEntrySchema),
	total: z.number(),
	totalRequests: z.number(),
	totalTokens: z.number(),
	totalCost: z.number(),
	...tokenBreakdownShape,
});

const providersWithHiddenRootMappings = providers
	.filter(
		(provider) =>
			provider.regionConfig && !provider.regionConfig.pinDefaultRegion,
	)
	.map((provider) => provider.id);

const getModelProviderMappings = createRoute({
	method: "get",
	path: "/model-provider-mappings",
	request: {
		query: z
			.object({
				search: z.string().optional(),
				providerId: z.string().optional(),
				modelId: z.string().optional(),
				sortBy: z
					.enum([
						"modelId",
						"providerId",
						"logsCount",
						"errorsCount",
						"clientErrorsCount",
						"gatewayErrorsCount",
						"upstreamErrorsCount",
						"cost",
						"avgTimeToFirstToken",
						"throughput",
						"updatedAt",
					])
					.optional(),
				sortOrder: z.enum(["asc", "desc"]).optional(),
				limit: z.coerce.number().optional(),
				offset: z.coerce.number().optional(),
				mode: catalogUsageModeSchema.default("total").optional(),
				from: z.string().optional(),
				to: z.string().optional(),
				...catalogFilterQueryShape,
			})
			.superRefine(requireCatalogUsageDateRange),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: modelProviderMappingsListSchema.openapi({}),
				},
			},
			description: "List of all model-provider mappings.",
		},
	},
});

admin.openapi(getModelProviderMappings, async (c) => {
	const query = c.req.valid("query");
	const sortBy = query.sortBy ?? "logsCount";
	const sortOrder = query.sortOrder ?? "desc";
	const limit = query.limit ?? 100;
	const offset = query.offset ?? 0;
	const search = query.search ?? "";
	const mode = query.mode ?? "total";
	const { from, to } = query;

	const concreteRegionalMapping = aliasedTable(
		tables.modelProviderMapping,
		"concrete_regional_mapping",
	);
	const visibleMappingClause =
		providersWithHiddenRootMappings.length === 0
			? undefined
			: or(
					notInArray(
						tables.modelProviderMapping.providerId,
						providersWithHiddenRootMappings,
					),
					isNotNull(tables.modelProviderMapping.region),
					sql`NOT EXISTS (
						SELECT 1
						FROM ${tables.modelProviderMapping} ${concreteRegionalMapping}
						WHERE ${concreteRegionalMapping.providerId} = ${tables.modelProviderMapping.providerId}
							AND ${concreteRegionalMapping.modelId} = ${tables.modelProviderMapping.modelId}
							AND ${concreteRegionalMapping.externalId} = ${tables.modelProviderMapping.externalId}
							AND ${concreteRegionalMapping.region} IS NOT NULL
					)`,
				);
	const searchClause = and(
		search
			? or(
					sql`${tables.modelProviderMapping.modelId} ILIKE ${"%" + search + "%"}`,
					sql`${tables.modelProviderMapping.providerId} ILIKE ${"%" + search + "%"}`,
				)
			: undefined,
		query.providerId
			? eq(tables.modelProviderMapping.providerId, query.providerId)
			: undefined,
		query.modelId
			? eq(tables.modelProviderMapping.modelId, query.modelId)
			: undefined,
	);
	const whereClause = and(visibleMappingClause, searchClause);

	const dateRange = (() => {
		if (!(from && to)) {
			return null;
		}

		let startDate: Date;
		let endDateExclusive: Date;
		if (from.includes("T") || from.includes("Z")) {
			startDate = new Date(from);
			endDateExclusive = new Date(to);
		} else {
			startDate = new Date(from + "T00:00:00");
			startDate.setUTCHours(0, 0, 0, 0);
			endDateExclusive = new Date(to + "T00:00:00");
			endDateExclusive.setUTCHours(0, 0, 0, 0);
			endDateExclusive.setDate(endDateExclusive.getDate() + 1);
		}

		return { startDate, endDateExclusive };
	})();

	// Ranges longer than 24h aggregate the hourly rollup so a full-window scan
	// across every mapping doesn't read minute rows (mirrors the models list).
	const mappingHistory = dateRange
		? pickMappingHistoryTable(
				isHourlyRange(dateRange.startDate, dateRange.endDateExclusive),
			)
		: null;

	const statsJoin = mappingHistory
		? db
				.select({
					mappingId: mappingHistory.table.modelProviderMappingId,
					logsCount:
						sql<number>`COALESCE(SUM(${mappingHistory.table.logsCount}), 0)`.as(
							"logsCount",
						),
					errorsCount:
						sql<number>`COALESCE(SUM(${mappingHistory.table.errorsCount}), 0)`.as(
							"errorsCount",
						),
					clientErrorsCount:
						sql<number>`COALESCE(SUM(${mappingHistory.table.clientErrorsCount}), 0)`.as(
							"clientErrorsCount",
						),
					gatewayErrorsCount:
						sql<number>`COALESCE(SUM(${mappingHistory.table.gatewayErrorsCount}), 0)`.as(
							"gatewayErrorsCount",
						),
					upstreamErrorsCount:
						sql<number>`COALESCE(SUM(${mappingHistory.table.upstreamErrorsCount}), 0)`.as(
							"upstreamErrorsCount",
						),
					cachedCount:
						sql<number>`COALESCE(SUM(${mappingHistory.table.cachedCount}), 0)`.as(
							"cachedCount",
						),
					avgTimeToFirstToken: avgEffectiveTtftSql(mappingHistory.table).as(
						"avgTimeToFirstToken",
					),
					throughput: avgThroughputSql(mappingHistory.table).as("throughput"),
					cost: sql<number>`COALESCE(SUM(cast(${mappingHistory.table.totalCost} as double precision)), 0)`.as(
						"cost",
					),
					...tokenBreakdownSums(mappingHistory.table),
				})
				.from(mappingHistory.table)
				.where(
					and(
						gte(mappingHistory.bucket, dateRange!.startDate),
						lt(mappingHistory.bucket, dateRange!.endDateExclusive),
						mode === "total"
							? undefined
							: eq(mappingHistory.table.usedMode, mode),
					),
				)
				.groupBy(mappingHistory.table.modelProviderMappingId)
				.as("mapping_stats_sub")
		: db
				.select({
					mappingId: tables.modelProviderMapping.id,
					logsCount: tables.modelProviderMapping.logsCount,
					errorsCount: tables.modelProviderMapping.errorsCount,
					clientErrorsCount: tables.modelProviderMapping.clientErrorsCount,
					gatewayErrorsCount: tables.modelProviderMapping.gatewayErrorsCount,
					upstreamErrorsCount: tables.modelProviderMapping.upstreamErrorsCount,
					cachedCount: tables.modelProviderMapping.cachedCount,
					avgTimeToFirstToken: sql<
						number | null
					>`COALESCE(${tables.modelProviderMapping.avgTimeToFirstReasoningToken}, ${tables.modelProviderMapping.avgTimeToFirstToken})`.as(
						"avgTimeToFirstToken",
					),
					throughput: sql<number | null>`NULL::float`.as("throughput"),
					// Cost and the token breakdown are only tracked in the history
					// table, so they are only available when a date range is provided
					// (mirrors the models list).
					cost: sql<number>`0`.as("cost"),
					inputTokens: sql<number>`0`.as("input_tokens"),
					cachedTokens: sql<number>`0`.as("cached_tokens"),
					cacheWriteTokens: sql<number>`0`.as("cache_write_tokens"),
					outputTokens: sql<number>`0`.as("output_tokens"),
					inputCost: sql<number>`0`.as("input_cost"),
					cachedInputCost: sql<number>`0`.as("cached_input_cost"),
					cacheWriteInputCost: sql<number>`0`.as("cache_write_input_cost"),
					outputCost: sql<number>`0`.as("output_cost"),
				})
				.from(tables.modelProviderMapping)
				.as("mapping_stats_sub");

	const totalsPromise = mappingHistory
		? db
				.select({
					totalRequests:
						sql<number>`COALESCE(SUM(${mappingHistory.table.logsCount}), 0)`.as(
							"totalRequests",
						),
					totalTokens:
						sql<number>`COALESCE(SUM(CAST(${mappingHistory.table.totalTokens} AS NUMERIC)), 0)`.as(
							"totalTokens",
						),
					totalCost:
						sql<number>`COALESCE(SUM(cast(${mappingHistory.table.totalCost} as double precision)), 0)`.as(
							"totalCost",
						),
					...tokenBreakdownSums(mappingHistory.table),
				})
				.from(mappingHistory.table)
				.innerJoin(
					tables.modelProviderMapping,
					eq(
						mappingHistory.table.modelProviderMappingId,
						tables.modelProviderMapping.id,
					),
				)
				.where(
					and(
						searchClause,
						gte(mappingHistory.bucket, dateRange!.startDate),
						lt(mappingHistory.bucket, dateRange!.endDateExclusive),
						mode === "total"
							? undefined
							: eq(mappingHistory.table.usedMode, mode),
						// Totals count each request once, whichever rows are rendered.
						countMappingHistoryOnce(
							mappingHistory.table,
							mappingHistory.bucket,
						),
					),
				)
		: Promise.resolve([
				{
					totalRequests: 0,
					totalTokens: 0,
					totalCost: 0,
					...EMPTY_TOKEN_BREAKDOWN,
				},
			]);

	const sortColumnMap = {
		modelId: tables.modelProviderMapping.modelId,
		providerId: tables.modelProviderMapping.providerId,
		logsCount: sql`COALESCE(${statsJoin.logsCount}, 0)`,
		errorsCount: sql`GREATEST(COALESCE(${statsJoin.errorsCount}, 0) - COALESCE(${statsJoin.clientErrorsCount}, 0), 0)`,
		clientErrorsCount: sql`COALESCE(${statsJoin.clientErrorsCount}, 0)`,
		gatewayErrorsCount: sql`COALESCE(${statsJoin.gatewayErrorsCount}, 0)`,
		upstreamErrorsCount: sql`COALESCE(${statsJoin.upstreamErrorsCount}, 0)`,
		cost: sql`COALESCE(${statsJoin.cost}, 0)`,
		avgTimeToFirstToken: statsJoin.avgTimeToFirstToken,
		throughput: statsJoin.throughput,
		updatedAt: tables.modelProviderMapping.updatedAt,
	} as const;

	const sortColumn = sortColumnMap[sortBy];

	const rowsWhereClause = and(
		whereClause,
		catalogFilterClause(query, {
			status: tables.modelProviderMapping.status,
			logsCount: statsJoin.logsCount,
			clientErrorsCount: statsJoin.clientErrorsCount,
			gatewayErrorsCount: statsJoin.gatewayErrorsCount,
			upstreamErrorsCount: statsJoin.upstreamErrorsCount,
			cost: statsJoin.cost,
			inputTokens: statsJoin.inputTokens,
			cachedTokens: statsJoin.cachedTokens,
			outputTokens: statsJoin.outputTokens,
		}),
	);

	const [[countResult], [totalsResult], rows] = await Promise.all([
		db
			.select({ count: sql<number>`COUNT(*)`.as("count") })
			.from(tables.modelProviderMapping)
			.leftJoin(
				statsJoin,
				eq(tables.modelProviderMapping.id, statsJoin.mappingId),
			)
			.where(rowsWhereClause),
		totalsPromise,
		db
			.select({
				id: tables.modelProviderMapping.id,
				modelId: tables.modelProviderMapping.modelId,
				externalId: tables.modelProviderMapping.externalId,
				region: tables.modelProviderMapping.region,
				providerId: tables.modelProviderMapping.providerId,
				providerName: tables.provider.name,
				status: tables.modelProviderMapping.status,
				logsCount: sql<number>`COALESCE(${statsJoin.logsCount}, 0)`.as(
					"logsCount",
				),
				errorsCount: sql<number>`COALESCE(${statsJoin.errorsCount}, 0)`.as(
					"errorsCount",
				),
				clientErrorsCount:
					sql<number>`COALESCE(${statsJoin.clientErrorsCount}, 0)`.as(
						"clientErrorsCount",
					),
				gatewayErrorsCount:
					sql<number>`COALESCE(${statsJoin.gatewayErrorsCount}, 0)`.as(
						"gatewayErrorsCount",
					),
				upstreamErrorsCount:
					sql<number>`COALESCE(${statsJoin.upstreamErrorsCount}, 0)`.as(
						"upstreamErrorsCount",
					),
				cachedCount: sql<number>`COALESCE(${statsJoin.cachedCount}, 0)`.as(
					"cachedCount",
				),
				cost: sql<number>`COALESCE(${statsJoin.cost}, 0)`.as("cost"),
				avgTimeToFirstToken: sql<
					number | null
				>`${statsJoin.avgTimeToFirstToken}`.as("avgTimeToFirstToken"),
				throughput: sql<number | null>`${statsJoin.throughput}`.as(
					"throughput",
				),
				...tokenBreakdownFromSub(statsJoin),
				updatedAt: tables.modelProviderMapping.updatedAt,
			})
			.from(tables.modelProviderMapping)
			.innerJoin(
				tables.provider,
				eq(tables.modelProviderMapping.providerId, tables.provider.id),
			)
			.leftJoin(
				statsJoin,
				eq(tables.modelProviderMapping.id, statsJoin.mappingId),
			)
			.where(rowsWhereClause)
			.orderBy(
				orderNullsLast(sortColumn, sortOrder),
				asc(tables.modelProviderMapping.id),
			)
			.limit(limit)
			.offset(offset),
	]);

	return c.json({
		mappings: rows.map((r) => ({
			id: r.id,
			modelId: r.modelId,
			externalId: r.externalId,
			region: r.region,
			providerId: r.providerId,
			providerName: r.providerName,
			status: r.status,
			logsCount: Number(r.logsCount ?? 0),
			errorsCount: Number(r.errorsCount ?? 0),
			clientErrorsCount: Number(r.clientErrorsCount ?? 0),
			gatewayErrorsCount: Number(r.gatewayErrorsCount ?? 0),
			upstreamErrorsCount: Number(r.upstreamErrorsCount ?? 0),
			cachedCount: Number(r.cachedCount ?? 0),
			cost: Number(r.cost ?? 0),
			avgTimeToFirstToken: r.avgTimeToFirstToken,
			throughput: r.throughput,
			...toTokenBreakdown(r),
			updatedAt: r.updatedAt.toISOString(),
		})),
		total: Number(countResult?.count ?? 0),
		totalRequests: Number(totalsResult?.totalRequests ?? 0),
		totalTokens: Number(totalsResult?.totalTokens ?? 0),
		totalCost: Number(totalsResult?.totalCost ?? 0),
		...toTokenBreakdown(totalsResult),
	});
});

// ── Unstable Model Mappings ─────────────────────────────────────────────────

// The candidate set of logs is bounded both ways: only the latest logs from the
// selected time window, capped at the caller-supplied log limit (most recent
// rows). Both default to the tightest setting (4h / 100 logs) for the cheapest,
// most-critical view; callers can widen either via query params. Retried logs are
// excluded by default because the gateway already recovered from those failures
// via a fallback provider, so they should not count against a mapping's
// stability — but callers can opt to include them via `includeRetried`.
const UNSTABLE_MAPPINGS_DEFAULT_LOG_LIMIT = 100;
const UNSTABLE_MAPPINGS_MAX_LOG_LIMIT = 1000000;

/**
 * Every `used_model` (`provider/model[:region]`) a canonical model id logs
 * under: catalogue mappings plus DB-only (Airside, deactivated) rows.
 * Custom-provider logs are prefixed with the key's own name and not matched.
 */
async function listUsedModelsForModelId(modelId: string) {
	const usedModels = new Set<string>();
	const add = (providerId: string, region: string | null | undefined) => {
		usedModels.add(`${providerId}/${modelId}`);
		if (region) {
			usedModels.add(`${providerId}/${modelId}:${region}`);
		}
	};

	const catalogueModel = models.find((model) => model.id === modelId);
	for (const mapping of expandAllProviderRegions(
		catalogueModel?.providers ?? [],
	)) {
		add(mapping.providerId, mapping.region);
	}

	const rows = await db
		.select({
			providerId: tables.modelProviderMapping.providerId,
			region: tables.modelProviderMapping.region,
		})
		.from(tables.modelProviderMapping)
		.where(eq(tables.modelProviderMapping.modelId, modelId));
	for (const row of rows) {
		add(row.providerId, row.region);
	}

	return [...usedModels];
}

/**
 * The key rows behind a per-key split, for the label an operator can relate
 * back to the credentials pages: the note when one is set, the mask otherwise.
 */
async function loadProviderKeyLabels(ids: (string | null)[]) {
	const providerKeyIds = [
		...new Set(ids.filter((id): id is string => id !== null)),
	];
	const rows =
		providerKeyIds.length > 0
			? await db
					.select({
						id: tables.providerKey.id,
						comment: tables.providerKey.comment,
						description: tables.providerKey.description,
						tokenMasked: tables.providerKey.tokenMasked,
						managed: tables.providerKey.managed,
					})
					.from(tables.providerKey)
					.where(inArray(tables.providerKey.id, providerKeyIds))
			: [];
	return new Map(rows.map((k) => [k.id, k]));
}

function describeProviderKey(
	labels: Awaited<ReturnType<typeof loadProviderKeyLabels>>,
	providerKeyId: string | null,
) {
	const keyRow = providerKeyId ? labels.get(providerKeyId) : undefined;
	if (!keyRow) {
		return {
			providerKeyLabel: null,
			providerKeyMaskedToken: null,
			providerKeyManaged: null,
		};
	}
	return {
		providerKeyLabel: keyRow.managed
			? managedProviderKeyName(keyRow)
			: keyRow.description?.trim() || "Bring your own key",
		providerKeyMaskedToken: keyRow.tokenMasked,
		providerKeyManaged: keyRow.managed,
	};
}

const unstableMappingEntrySchema = z.object({
	modelId: z.string(),
	// Region suffix parsed from `used_model`, if any. Needed to disambiguate
	// regional mappings, which are unique on (model_id, provider_id, region).
	region: z.string().nullable(),
	// The raw `used_model` log value (`provider/model[:region]`); the error-detail
	// drilldown queries logs by this exact value.
	usedModel: z.string(),
	providerId: z.string(),
	providerName: z.string(),
	/**
	 * Only populated when the ranking is split by provider key: the credential
	 * (managed or BYOK) whose token served this row's traffic. Null with the
	 * split on means the traffic ran on env-var keys, or failed before a
	 * credential was resolved — there is no key row to attribute it to.
	 */
	providerKeyId: z.string().nullable(),
	/** Operator note for managed keys or customer description for BYOK keys. */
	providerKeyLabel: z.string().nullable(),
	/** Masked credential shown only as hover context in the admin UI. */
	providerKeyMaskedToken: z.string().nullable(),
	providerKeyManaged: z.boolean().nullable(),
	logsCount: z.number(),
	errorsCount: z.number(),
	errorRate: z.number(),
});

const unstableMappingsListSchema = z.object({
	mappings: z.array(unstableMappingEntrySchema),
	sampledLogs: z.number(),
	windowHours: z.number(),
	logLimit: z.number(),
	includeRetried: z.boolean(),
	ignoreExpected: z.boolean(),
	splitByKey: z.boolean(),
	includeByok: z.boolean(),
	errorScope: errorScopeSchema,
	// Number of ignore matchers applied to this ranking (0 when disabled).
	ignoredMatcherCount: z.number(),
	// The exact `used_model` the ranking is narrowed to, if any.
	mapping: z.string().nullable(),
	// The canonical model id the ranking is narrowed to (all its mappings).
	modelId: z.string().nullable(),
	// The error-details substring an error must contain to count, if any.
	errorMessage: z.string().nullable(),
});

const getUnstableMappings = createRoute({
	method: "get",
	path: "/unstable-mappings",
	request: {
		query: z.object({
			limit: z.coerce.number().min(1).max(200).optional(),
			logLimit: z.coerce
				.number()
				.min(1)
				.max(UNSTABLE_MAPPINGS_MAX_LOG_LIMIT)
				.optional(),
			includeRetried: z.enum(["true", "false"]).optional(),
			window: mappingErrorWindowSchema.optional(),
			ignoreExpected: z.enum(["true", "false"]).optional(),
			splitByKey: z.enum(["true", "false"]).optional(),
			includeByok: z.enum(["true", "false"]).optional(),
			errorScope: errorScopeSchema.optional(),
			/** Exact `used_model` (`provider/model[:region]`); requires `provider`. */
			model: z.string().optional(),
			provider: z.string().optional(),
			/** Canonical model id; matches every provider/region mapping of it. */
			modelId: z.string().optional(),
			/** Only errors whose public or internal details contain this text count. */
			errorMessage: z.string().max(500).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: unstableMappingsListSchema.openapi({}),
				},
			},
			description:
				"Model-provider mappings ranked by error rate over the latest non-retried logs.",
		},
	},
});

admin.openapi(getUnstableMappings, async (c) => {
	const query = c.req.valid("query");
	const limit = query.limit ?? 50;
	const includeRetried = query.includeRetried === "true";
	const logLimit = query.logLimit ?? UNSTABLE_MAPPINGS_DEFAULT_LOG_LIMIT;
	const retriedClause = includeRetried ? sql`` : notRetriedClause;
	const ignoreExpected = query.ignoreExpected !== "false";
	const splitByKey = query.splitByKey === "true";
	const includeByok = query.includeByok === "true";
	const byokClause = includeByok ? sql`` : platformOnlyClause;
	const errorScope = query.errorScope ?? "non_client";
	const { interval: windowInterval, hours: windowHours } =
		resolveMappingErrorWindow(query.window);
	const mapping = query.model && query.provider ? query.model : null;
	const providerClause =
		mapping !== null
			? sql`AND ${tables.log.usedProvider} = ${query.provider}`
			: sql``;
	const canonicalModelId = query.modelId || null;
	// The exact `used_model` values the sample is scoped to; null samples all.
	const scopedUsedModels =
		mapping !== null
			? [mapping]
			: canonicalModelId !== null
				? await listUsedModelsForModelId(canonicalModelId)
				: null;

	// With the split off every row carries a constant NULL key, so the extra
	// GROUP BY column is a no-op and both modes share one query shape.
	const providerKeyExpr = splitByKey
		? sql`${tables.log.providerKeyId}`
		: sql`NULL::text`;

	// When ignore matchers apply, errors matching any matcher count as
	// successes: the log stays in the sample (denominator) but no longer counts
	// against the mapping. NULL error details coalesce to "no match" so errors
	// without details are still counted. The full matcher count is returned
	// regardless so the UI can surface it even when ignoring is toggled off.
	const ignoredMatchers = await listIgnoredErrorMatchers();
	const errorMessage = query.errorMessage?.trim() || null;
	// A message filter narrows which errors count, not which logs are sampled,
	// so the rate stays "share of traffic failing with this message".
	const errorMessageClause =
		errorMessage !== null
			? sql` AND ${buildErrorMessageMatchExpr(errorMessage)}`
			: sql``;
	const hasErrorExpr =
		ignoreExpected && ignoredMatchers.length > 0
			? sql`(${tables.log.hasError} AND NOT COALESCE((${buildIgnoredErrorMatchExpr(ignoredMatchers)}), false)${errorMessageClause})`
			: sql`(${tables.log.hasError}${errorMessageClause})`;

	// The latest `logLimit` logs in the window matching `scopeClause`.
	const sampleLogs = (scopeClause: SQL) => sql`
		SELECT ${tables.log.usedModel} AS used_model,
			${tables.log.usedProvider} AS used_provider,
			${providerKeyExpr} AS provider_key_id,
			${hasErrorExpr} AS has_error,
			${tables.log.createdAt} AS created_at
		FROM ${tables.log}
		WHERE ${tables.log.createdAt} >= ${windowInterval}
			${buildUnstableErrorScopeClause(errorScope)}
			${retriedClause}
			${byokClause}
			${scopeClause}
		ORDER BY ${tables.log.createdAt} DESC
		LIMIT ${logLimit}`;
	// No index yields `used_model IN (...)` in created_at order, so a single
	// scoped query walks every log in the window. One branch per `used_model`
	// is an ordered (used_model, created_at) index scan each; the planner
	// merges the branches and stops at the limit.
	const recentLogs =
		scopedUsedModels === null
			? sampleLogs(sql``)
			: scopedUsedModels.length === 0
				? sampleLogs(sql`AND false`)
				: sql`
					SELECT * FROM (${sql.join(
						scopedUsedModels.map(
							(usedModel) =>
								sql`(${sampleLogs(sql`AND ${tables.log.usedModel} = ${usedModel} ${providerClause}`)})`,
						),
						sql` UNION ALL `,
					)}) AS scoped_logs
					ORDER BY created_at DESC
					LIMIT ${logLimit}`;

	// LEFT JOIN from the one-row sample count keeps sampled_logs when no
	// mapping has errors; that row's mapping columns are null.
	const rows = await db.execute<{
		used_model: string | null;
		used_provider: string;
		provider_key_id: string | null;
		logs_count: string;
		errors_count: string;
		error_rate: string;
		sampled_logs: string;
	}>(sql`
		WITH recent_logs AS (${recentLogs}),
		sample AS (SELECT COUNT(*) AS sampled_logs FROM recent_logs),
		ranked AS (
			SELECT used_model,
				used_provider,
				provider_key_id,
				COUNT(*) AS logs_count,
				COUNT(*) FILTER (WHERE has_error) AS errors_count,
				COUNT(*) FILTER (WHERE has_error)::float / COUNT(*) AS error_rate
			FROM recent_logs
			GROUP BY used_model, used_provider, provider_key_id
			HAVING COUNT(*) FILTER (WHERE has_error) > 0
			ORDER BY error_rate DESC, errors_count DESC
			LIMIT ${limit}
		)
		SELECT sample.sampled_logs, ranked.*
		FROM sample LEFT JOIN ranked ON true
		ORDER BY ranked.error_rate DESC NULLS LAST, ranked.errors_count DESC
	`);

	const sampledLogs =
		rows.rows.length > 0 ? Number(rows.rows[0].sampled_logs) : 0;
	const resultRows = rows.rows.filter(
		(r): r is typeof r & { used_model: string } => r.used_model !== null,
	);
	const providerIds = [...new Set(resultRows.map((r) => r.used_provider))];
	const providerRows =
		providerIds.length > 0
			? await db.query.provider.findMany({
					where: { id: { in: providerIds } },
					columns: { id: true, name: true },
				})
			: [];
	const providerNameMap = new Map(providerRows.map((p) => [p.id, p.name]));

	const providerKeyLabels = await loadProviderKeyLabels(
		resultRows.map((r) => r.provider_key_id),
	);

	return c.json({
		mappings: resultRows.map((r) => {
			const { modelId, region } = parseUsedModel(r.used_model, r.used_provider);
			return {
				modelId,
				region,
				usedModel: r.used_model,
				providerId: r.used_provider,
				providerName: providerNameMap.get(r.used_provider) ?? r.used_provider,
				providerKeyId: r.provider_key_id,
				...describeProviderKey(providerKeyLabels, r.provider_key_id),
				logsCount: Number(r.logs_count),
				errorsCount: Number(r.errors_count),
				errorRate: Number(r.error_rate),
			};
		}),
		sampledLogs,
		windowHours,
		logLimit,
		includeRetried,
		ignoreExpected,
		splitByKey,
		includeByok,
		errorScope,
		ignoredMatcherCount: ignoredMatchers.length,
		mapping,
		modelId: canonicalModelId,
		errorMessage,
	});
});

const unstableMappingErrorsSchema = mappingErrorShapesSchema.extend({
	groupByKey: z.boolean(),
	groupByStream: z.boolean(),
	timeline: errorTimelineSchema,
	/** Keys in the sample, most errors first; empty unless grouped by key. */
	keys: z.array(
		z.object({
			providerKeyId: z.string().nullable(),
			providerKeyLabel: z.string().nullable(),
			providerKeyMaskedToken: z.string().nullable(),
			providerKeyManaged: z.boolean().nullable(),
			errorsCount: z.number(),
		}),
	),
});

const getUnstableMappingErrors = createRoute({
	method: "get",
	path: "/unstable-mappings/errors",
	request: {
		query: z.object({
			model: z.string(),
			provider: z.string(),
			includeRetried: z.enum(["true", "false"]).optional(),
			window: mappingErrorWindowSchema.optional(),
			logLimit: z.coerce
				.number()
				.min(1)
				.max(UNSTABLE_MAPPINGS_MAX_LOG_LIMIT)
				.optional(),
			ignoreExpected: z.enum(["true", "false"]).optional(),
			includeByok: z.enum(["true", "false"]).optional(),
			errorScope: errorScopeSchema.optional(),
			/**
			 * Narrows the sample to one provider key, mirroring a row of the
			 * key-split ranking. The literal `__unattributed__` selects logs with
			 * no key at all (env-var credentials, or failures that never resolved
			 * one).
			 */
			providerKeyId: z.string().optional(),
			/**
			 * Only the error classes the Incidents counts use: upstream and
			 * gateway errors, plus client errors under `errorScope=all|client`.
			 */
			incidentsOnly: z.enum(["true", "false"]).optional(),
			/**
			 * Top error shapes per provider key instead of overall. Ignored when
			 * `providerKeyId` already narrows the sample to one key.
			 */
			groupByKey: z.enum(["true", "false"]).optional(),
			/** Only errors whose public or internal details contain this text. */
			errorMessage: z.string().max(500).optional(),
			/**
			 * Split each error into its streaming and non-streaming occurrences
			 * instead of one shape carrying both counts.
			 */
			groupByStream: z.enum(["true", "false"]).optional(),
			/** Mask ids, hashes and long numbers so near-identical errors group (default). */
			groupSimilar: z.enum(["true", "false"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: unstableMappingErrorsSchema.openapi({}),
				},
			},
			description:
				"Top 10 error details for a mapping over the latest error logs.",
		},
	},
});

admin.openapi(getUnstableMappingErrors, async (c) => {
	const {
		model,
		provider,
		includeRetried,
		window,
		logLimit,
		ignoreExpected,
		includeByok,
		errorScope,
		providerKeyId,
		incidentsOnly,
		groupByKey: groupByKeyParam,
		errorMessage: errorMessageParam,
		groupByStream: groupByStreamParam,
		groupSimilar,
	} = c.req.valid("query");
	const errorMessage = errorMessageParam?.trim() || null;
	const groupByKey = groupByKeyParam === "true" && providerKeyId === undefined;
	const groupByStream = groupByStreamParam === "true";
	const sampleLimit = logLimit ?? UNSTABLE_MAPPINGS_DEFAULT_LOG_LIMIT;
	const retriedClause = includeRetried === "true" ? sql`` : notRetriedClause;
	const byokClause = byokClauseFor(includeByok);
	const {
		interval: windowInterval,
		hours: windowHours,
		bucketSeconds,
	} = resolveMappingErrorWindow(window);
	const providerKeyClause =
		providerKeyId === undefined
			? sql``
			: providerKeyId === "__unattributed__"
				? sql`AND ${tables.log.providerKeyId} IS NULL`
				: sql`AND ${tables.log.providerKeyId} = ${providerKeyId}`;

	// Mirror the ranking view: drop errors matching an ignore matcher so the
	// drilldown shows the same errors that counted against the mapping.
	const ignoredMatchers =
		ignoreExpected !== "false" ? await listIgnoredErrorMatchers() : [];

	const shapes = await queryMappingErrorShapes({
		usedModel: model,
		provider,
		windowInterval,
		sampleLimit,
		groupByKey,
		bucketSeconds,
		splitByStream: groupByStream,
		groupSimilar: groupSimilar !== "false",
		extraClauses: [
			providerKeyClause,
			retriedClause,
			byokClause,
			buildIgnoredErrorsClause(ignoredMatchers),
			incidentsOnly === "true"
				? buildIncidentErrorScopeClause(errorScope ?? "non_client")
				: buildUnstableErrorScopeClause(errorScope ?? "non_client"),
			errorMessage !== null
				? sql`AND ${buildErrorMessageMatchExpr(errorMessage)}`
				: sql``,
		],
	});

	const keyErrors = new Map<string | null, number>();
	if (groupByKey) {
		for (const error of shapes.errors) {
			keyErrors.set(error.providerKeyId ?? null, error.keyErrors ?? 0);
		}
	}
	const providerKeyLabels = await loadProviderKeyLabels([...keyErrors.keys()]);

	return c.json({
		...shapes,
		groupByKey,
		groupByStream,
		timeline: buildErrorTimeline(windowHours, bucketSeconds),
		keys: [...keyErrors].map(([id, errorsCount]) => ({
			providerKeyId: id,
			...describeProviderKey(providerKeyLabels, id),
			errorsCount,
		})),
	});
});

const unstableScopeOptionSchema = z.object({
	id: z.string(),
	source: z.enum(["catalogue", "airside"]),
});

const unstableScopeOptionsSchema = z.object({
	/** Canonical model ids, matching every provider/region mapping of one. */
	modelIds: z.array(unstableScopeOptionSchema),
	/** Exact `used_model` values (`provider/model[:region]`). */
	mappings: z.array(unstableScopeOptionSchema),
});

/**
 * Scope suggestions for the ranking filter: the static catalogue plus the
 * DB-only Airside listings, both in the `provider/model[:region]` shape the
 * filter matches `used_model` against. An Airside listing that supersedes a
 * catalogue mapping is reported once, under its Airside source.
 */
async function listUnstableScopeOptions() {
	const modelIds = new Map<string, CatalogueSource>();
	const mappings = new Map<string, CatalogueSource>();

	for (const model of models) {
		modelIds.set(model.id, "catalogue");
		for (const mapping of expandAllProviderRegions(model.providers)) {
			const region = mapping.region ? `:${mapping.region}` : "";
			mappings.set(`${mapping.providerId}/${model.id}${region}`, "catalogue");
		}
	}

	const airsideRows = await db
		.select({
			providerId: tables.modelProviderMapping.providerId,
			modelId: tables.modelProviderMapping.modelId,
			region: tables.modelProviderMapping.region,
		})
		.from(tables.modelProviderMapping)
		.where(
			and(
				eq(tables.modelProviderMapping.source, "airside"),
				eq(tables.modelProviderMapping.status, "active"),
			),
		);

	for (const row of airsideRows) {
		if (!modelIds.has(row.modelId)) {
			modelIds.set(row.modelId, "airside");
		}
		const region = row.region ? `:${row.region}` : "";
		mappings.set(`${row.providerId}/${row.modelId}${region}`, "airside");
	}

	const serialize = (entries: Map<string, CatalogueSource>) =>
		Array.from(entries, ([id, source]) => ({ id, source })).sort((a, b) =>
			a.id.localeCompare(b.id),
		);

	return { modelIds: serialize(modelIds), mappings: serialize(mappings) };
}

const getUnstableScopeOptions = createRoute({
	method: "get",
	path: "/unstable-mappings/scope-options",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: unstableScopeOptionsSchema.openapi({}),
				},
			},
			description:
				"Canonical model ids and mappings the unstable ranking can be scoped to.",
		},
	},
});

admin.openapi(getUnstableScopeOptions, async (c) => {
	return c.json(await listUnstableScopeOptions());
});

// ── Ignored Error Matchers ──────────────────────────────────────────────────

const ignoredErrorMatcherSchema = z.object({
	id: z.string(),
	pattern: z.string().nullable(),
	statusCode: z.number().nullable(),
	createdAt: z.string(),
});

const ignoredErrorMatchersListSchema = z.object({
	matchers: z.array(ignoredErrorMatcherSchema),
});

function serializeIgnoredErrorMatcher(matcher: {
	id: string;
	pattern: string | null;
	statusCode: number | null;
	createdAt: Date;
}) {
	return {
		id: matcher.id,
		pattern: matcher.pattern,
		statusCode: matcher.statusCode,
		createdAt: matcher.createdAt.toISOString(),
	};
}

const getIgnoredErrorMatchers = createRoute({
	method: "get",
	path: "/unstable-mappings/ignored-errors",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: ignoredErrorMatchersListSchema.openapi({}),
				},
			},
			description:
				"Substring matchers for expected upstream errors ignored by the unstable mappings rankings.",
		},
	},
});

admin.openapi(getIgnoredErrorMatchers, async (c) => {
	const matchers = await listIgnoredErrorMatchers();
	return c.json({ matchers: matchers.map(serializeIgnoredErrorMatcher) });
});

const createIgnoredErrorMatcher = createRoute({
	method: "post",
	path: "/unstable-mappings/ignored-errors",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							pattern: z.string().trim().min(1).max(500).nullish(),
							statusCode: z.number().int().min(100).max(599).nullish(),
						})
						.refine(
							(value) =>
								(value.pattern ?? null) !== null ||
								(value.statusCode ?? null) !== null,
							{ message: "Provide a pattern or a status code" },
						)
						.openapi({}),
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: ignoredErrorMatcherSchema.openapi({}),
				},
			},
			description: "Created ignored error matcher.",
		},
		409: {
			description:
				"A matcher with this pattern/status code combination already exists.",
		},
	},
});

admin.openapi(createIgnoredErrorMatcher, async (c) => {
	const { pattern, statusCode } = c.req.valid("json");

	const [created] = await db
		.insert(tables.ignoredErrorMatcher)
		.values({ pattern: pattern ?? null, statusCode: statusCode ?? null })
		.onConflictDoNothing()
		.returning();

	if (!created) {
		throw new HTTPException(409, {
			message:
				"A matcher with this pattern/status code combination already exists",
		});
	}

	return c.json(serializeIgnoredErrorMatcher(created), 201);
});

const deleteIgnoredErrorMatcher = createRoute({
	method: "delete",
	path: "/unstable-mappings/ignored-errors/{id}",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Ignored error matcher deleted.",
		},
		404: {
			description: "Matcher not found.",
		},
	},
});

admin.openapi(deleteIgnoredErrorMatcher, async (c) => {
	const { id } = c.req.valid("param");

	const deleted = await db
		.delete(tables.ignoredErrorMatcher)
		.where(eq(tables.ignoredErrorMatcher.id, id))
		.returning();

	if (deleted.length === 0) {
		throw new HTTPException(404, { message: "Matcher not found" });
	}

	return c.json({ success: true });
});

// ── Enterprise Contact Submissions ──────────────────────────────────────────

const contactSubmissionSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	name: z.string(),
	email: z.string(),
	country: z.string(),
	size: z.string(),
	seats: z.string().nullable(),
	needs: z.array(z.string()).nullable(),
	deployment: z.enum(["self_host", "cloud", "not_sure"]).nullable(),
	message: z.string(),
	ipAddress: z.string().nullable(),
	userAgent: z.string().nullable(),
	spamFilterStatus: z.string(),
	rejectionReason: z.string().nullable(),
	archivedAt: z.string().nullable(),
});

const contactSubmissionsListSchema = z.object({
	submissions: z.array(contactSubmissionSchema),
	total: z.number(),
});

const contactSubmissionsSortBySchema = z.enum([
	"createdAt",
	"name",
	"email",
	"spamFilterStatus",
]);

const getContactSubmissions = createRoute({
	method: "get",
	path: "/contact-submissions",
	request: {
		query: z.object({
			limit: z.coerce.number().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
			search: z.string().optional(),
			status: z
				.enum([
					"pending",
					"rejected",
					"unconfirmed",
					"delivered",
					"delivery_failed",
				])
				.optional(),
			sortBy: contactSubmissionsSortBySchema.default("createdAt").optional(),
			sortOrder: sortOrderSchema.default("desc").optional(),
			archived: z
				.enum(["true", "false"])
				.default("false")
				.transform((v) => v === "true")
				.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: contactSubmissionsListSchema.openapi({}),
				},
			},
			description: "List of enterprise contact submissions.",
		},
	},
});

admin.openapi(getContactSubmissions, async (c) => {
	const {
		limit = 50,
		offset = 0,
		search,
		status,
		sortBy = "createdAt",
		sortOrder = "desc",
		archived = false,
	} = c.req.valid("query");

	const t = tables.enterpriseContactSubmission;

	const conditions = [];
	if (search) {
		conditions.push(
			or(
				sql`${t.name} ILIKE ${"%" + search + "%"}`,
				sql`${t.email} ILIKE ${"%" + search + "%"}`,
				sql`${t.message} ILIKE ${"%" + search + "%"}`,
			),
		);
	}
	if (status) {
		conditions.push(eq(t.spamFilterStatus, status));
	}
	conditions.push(archived ? isNotNull(t.archivedAt) : isNull(t.archivedAt));

	const where = and(...conditions);

	const sortColumn = {
		createdAt: t.createdAt,
		name: t.name,
		email: t.email,
		spamFilterStatus: t.spamFilterStatus,
	}[sortBy];

	const orderFn = sortOrder === "asc" ? asc : desc;

	const [submissions, countResult] = await Promise.all([
		db
			.select({
				id: t.id,
				createdAt: t.createdAt,
				name: t.name,
				email: t.email,
				country: t.country,
				size: t.size,
				seats: t.seats,
				needs: t.needs,
				deployment: t.deployment,
				message: t.message,
				ipAddress: t.ipAddress,
				userAgent: t.userAgent,
				spamFilterStatus: t.spamFilterStatus,
				rejectionReason: t.rejectionReason,
				archivedAt: t.archivedAt,
			})
			.from(t)
			.where(where)
			.orderBy(orderFn(sortColumn), asc(t.id))
			.limit(limit)
			.offset(offset),
		db
			.select({ count: sql<number>`COUNT(*)`.as("count") })
			.from(t)
			.where(where),
	]);

	return c.json({
		submissions: submissions.map((s) => ({
			...s,
			createdAt: s.createdAt.toISOString(),
			archivedAt: s.archivedAt?.toISOString() ?? null,
		})),
		total: Number(countResult[0]?.count ?? 0),
	});
});

// ── Single Contact Submission ───────────────────────────────────────────────

const getContactSubmission = createRoute({
	method: "get",
	path: "/contact-submissions/{id}",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: contactSubmissionSchema
						// Vouches for the inquiry this page shows, and nothing
						// newer; pass it back on reply.
						.extend({ draftToken: z.string().nullable() })
						.openapi({}),
				},
			},
			description: "Single enterprise contact submission.",
		},
	},
});

admin.openapi(getContactSubmission, async (c) => {
	const { id } = c.req.valid("param");
	const t = tables.enterpriseContactSubmission;

	const rows = await db
		.select({
			id: t.id,
			createdAt: t.createdAt,
			name: t.name,
			email: t.email,
			country: t.country,
			size: t.size,
			seats: t.seats,
			needs: t.needs,
			deployment: t.deployment,
			message: t.message,
			ipAddress: t.ipAddress,
			userAgent: t.userAgent,
			spamFilterStatus: t.spamFilterStatus,
			rejectionReason: t.rejectionReason,
			archivedAt: t.archivedAt,
		})
		.from(t)
		.where(eq(t.id, id))
		.limit(1);

	const submission = rows[0];
	if (!submission) {
		throw new HTTPException(404, { message: "Submission not found" });
	}

	return c.json({
		...submission,
		createdAt: submission.createdAt.toISOString(),
		archivedAt: submission.archivedAt?.toISOString() ?? null,
		// Vouches for this inquiry, nothing else.
		draftToken: issueDraftToken([[submission.email, submission.createdAt]]),
	});
});

// ── Reply to Contact Submission ─────────────────────────────────────────────

const replyContactSubmission = createRoute({
	method: "post",
	path: "/contact-submissions/{id}/reply",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							subject: z.string().min(1),
							body: z.string().min(1),
							...sendGuardFields,
						})
						// No Bcc or other unknown recipient field slips past the guard.
						.strict(),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							success: z.boolean(),
							message: z.string(),
							// Set when the reply went out but its CRM feed write failed.
							warning: z.string().nullable(),
						})
						.openapi({}),
				},
			},
			description:
				"Reply sent from the shared CRM mailbox and logged on the lead's CRM account.",
		},
	},
});

admin.openapi(replyContactSubmission, async (c) => {
	const { id } = c.req.valid("param");
	const {
		subject,
		body: emailBody,
		draftToken,
		override,
	} = c.req.valid("json");
	const actorEmail = c.get("user")?.email ?? null;
	const t = tables.enterpriseContactSubmission;

	const rows = await db
		.select({ email: t.email, name: t.name })
		.from(t)
		.where(eq(t.id, id))
		.limit(1);

	const submission = rows[0];
	if (!submission) {
		throw new HTTPException(404, { message: "Submission not found" });
	}
	const email = submission.email.trim().toLowerCase();

	// A lead is a sales conversation: it goes out from the shared contact@
	// inbox (Sent copy, thread, CRM feed), never a colleague's mailbox or the
	// account-email domain.
	const mailbox = await sharedMailbox(CONTACT_ADDRESS);
	if (!mailbox) {
		throw new HTTPException(409, {
			message: `Connect ${CONTACT_ADDRESS} in CRM settings and share it first: replies to leads go out from that mailbox only.`,
		});
	}
	const shown = draftShownFromToken(draftToken);
	const accounts = await resolveOutreachAccounts(email);
	const accountId =
		accounts[0]?.id ?? corporateDomain(email) ?? `lead:${email}`;
	const logged = await withOutreachLock(
		[email],
		[accountId, ...accounts.map((a) => a.id)],
		async (renewLock) => {
			await enforceSendGuard({
				recipients: [email],
				accounts,
				// It answers the lead's own inquiry.
				purpose: "reply",
				shown,
				override,
				actorEmail,
				channel: `contact form reply from ${mailbox.accountEmail}`,
				noteOn: { accountId },
			});
			await renewLock();
			const sent = await sendCrmMail(
				mailbox,
				{
					from: { email: mailbox.accountEmail, name: mailbox.displayName },
					to: [{ email, name: submission.name }],
					cc: [],
					subject,
					text: emailBody,
				},
				{ accountId, authorEmail: actorEmail },
			);
			try {
				await logCrmMail({
					accountId,
					mailbox: mailbox.accountEmail,
					messageId: sent.id,
					to: [{ email, name: submission.name }],
					subject,
					text: emailBody,
					reply: true,
					authorEmail: actorEmail,
				});
				return true;
			} catch (error) {
				// The reply is out; failing the request would invite a resend.
				logger.error("Contact form reply sent but not logged on its account", {
					submissionId: id,
					accountId: withoutAddresses(accountId),
					messageId: sent.id,
					error: errorClass(error),
				});
				return false;
			}
		},
	);

	return c.json({
		success: true,
		message: "Reply sent successfully.",
		warning: logged ? null : SENT_NOT_LOGGED,
	});
});

// ── Send Email to Any User ──────────────────────────────────────────────────

const sendEmail = createRoute({
	method: "post",
	path: "/send-email",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z
						.object({
							to: z.string().email(),
							subject: z.string().min(1),
							body: z.string().min(1),
							/**
							 * Admins compose the body, so only they can say what it is.
							 * "marketing" honours the suppression list and adds an
							 * unsubscribe footer and headers.
							 */
							category: z.enum(["transactional", "marketing"]),
							...sendGuardFields,
						})
						// No Bcc or other unknown recipient field slips past the guard.
						.strict(),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z
						.object({
							success: z.boolean(),
							message: z.string(),
							// Set when the email went out but its CRM feed write failed.
							warning: z.string().nullable(),
						})
						.openapi({}),
				},
			},
			description: "Email sent or failed.",
		},
	},
});

admin.openapi(sendEmail, async (c) => {
	const {
		to,
		subject,
		body: emailBody,
		category,
		override,
	} = c.req.valid("json");
	const actorEmail = c.get("user")?.email ?? null;

	// Leads and Growth prospects hear from sales through the CRM (Gmail) or
	// Growth (the outreach domain), never account email: an admin can label
	// any copy "transactional", so the label cannot be what lets it through.
	const [accounts, prospects] = await Promise.all([
		resolveOutreachAccounts(to),
		growthProspectsFor(to),
	]);
	const sales = [
		...accounts
			.filter((a) => a.stage !== "customer" || category === "marketing")
			.map((a) => `${a.name} in the CRM`),
		...prospects.map((p) => `${p.name} in Growth`),
	];
	if (sales.length > 0) {
		throw new HTTPException(409, {
			message: `${to} is a sales contact (${sales.join(", ")}). Email them from the CRM or Growth, which send through Gmail or the outreach domain, never account email.`,
		});
	}
	// Customers' account email still passes the guard. Anyone else is unknown to
	// sales (a self-serve user, say), so there is no conversation to guard.
	if (accounts.length > 0) {
		return await withOutreachLock(
			[to],
			accounts.map((a) => a.id),
			async (renewLock) => {
				await enforceSendGuard({
					recipients: [to],
					accounts,
					purpose: "transactional",
					override,
					actorEmail,
					channel: "admin transactional email",
				});
				await renewLock();
				return c.json(
					await sendAdminEmail({
						to,
						subject,
						emailBody,
						category,
						accountIds: accounts.map((a) => a.id),
						actorEmail,
					}),
				);
			},
		);
	}
	return c.json(
		await sendAdminEmail({
			to,
			subject,
			emailBody,
			category,
			accountIds: [],
			actorEmail,
		}),
	);
});

const ACCOUNT_EMAIL_TIMEOUT_MS = 15_000;

async function sendAdminEmail(input: {
	to: string;
	subject: string;
	emailBody: string;
	category: "transactional" | "marketing";
	accountIds: string[];
	actorEmail: string | null;
}): Promise<{ success: boolean; message: string; warning: string | null }> {
	const { to, subject, emailBody, category, actorEmail } = input;
	const resend = getResendClient();
	if (!resend) {
		return {
			success: false,
			message: "Email service is not configured.",
			warning: null,
		};
	}

	const isMarketing = category === "marketing";
	if (isMarketing && (await isEmailSuppressed(to, "marketing"))) {
		return {
			success: false,
			message: "Recipient has unsubscribed from marketing email.",
			warning: null,
		};
	}

	const token = isMarketing
		? signUnsubscribeToken({ email: to, category: "marketing" })
		: null;

	const { data, error } = await withTimeout(
		resend.emails.send({
			from: fromEmail,
			to: [to],
			replyTo: replyToEmail,
			subject,
			text: token
				? `${emailBody}${renderFooterText("marketing", token)}`
				: `${emailBody}${renderFooterText("transactional")}`,
			...(token ? { headers: buildUnsubscribeHeaders(token) } : {}),
		}),
		ACCOUNT_EMAIL_TIMEOUT_MS,
		"Resend did not respond in time",
	).catch((error: unknown) => {
		// No answer at all reads like Resend's own server error: unclear.
		logger.error("Admin email got no answer from Resend", {
			error: errorClass(error),
		});
		return { data: null, error: null };
	});

	if (!data) {
		if (error && isDefiniteRejection(error)) {
			return {
				success: false,
				message: `Failed to send: ${error.message}`,
				warning: null,
			};
		}
		const noted = await noteUnconfirmedMail({
			accountIds: input.accountIds,
			from: fromEmail,
			recipients: [to],
			subject,
			text: emailBody,
			authorEmail: actorEmail,
		});
		return {
			success: false,
			message: `Resend did not confirm this email, so it may have gone out. Check the Resend logs before sending it again.${noted === "all" ? "" : notRecorded("the Resend logs", noted)}`,
			warning: null,
		};
	}

	// Logged on the account, so the send guard sees it next time. The email
	// is out either way; failing the request would invite a resend.
	try {
		for (const accountId of input.accountIds) {
			await db
				.insert(tables.crmAccount)
				.values({ id: accountId })
				.onConflictDoNothing();
			await db
				.insert(tables.crmActivity)
				.values({
					accountId,
					kind: "email",
					subject,
					body: `Sent from ${fromEmail} (transactional) to ${to}\n\n${emailBody}`,
					contactEmail: to.toLowerCase(),
					authorEmail: actorEmail,
					externalRef: `${RESEND_SENT_REF}${data.id}:${accountId}`,
				})
				.onConflictDoNothing();
		}
	} catch (error) {
		logger.error("Admin email sent but not logged on its CRM account", {
			accountIds: input.accountIds.map(withoutAddresses),
			messageId: data.id,
			error: errorClass(error),
		});
		return { success: true, message: "Email sent.", warning: SENT_NOT_LOGGED };
	}

	return { success: true, message: "Email sent successfully.", warning: null };
}

// ── Chat Support Logs ───────────────────────────────────────────────────────

const chatSupportConversationSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	name: z.string().nullable(),
	email: z.string().nullable(),
	ipAddress: z.string().nullable(),
	userAgent: z.string().nullable(),
	messageCount: z.number(),
	escalatedAt: z.string().nullable(),
	archivedAt: z.string().nullable(),
	resolvedAt: z.string().nullable(),
	rating: z.number().int().min(0).max(5).nullable(),
	firstMessage: z.string().nullable(),
});

const chatSupportConversationsListSchema = z.object({
	conversations: z.array(chatSupportConversationSchema),
	total: z.number(),
});

const chatSupportMessageSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	role: z.string(),
	content: z.string(),
	sequence: z.number(),
	reaction: z.enum(["like", "dislike"]).nullable(),
});

const chatSupportConversationDetailSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	name: z.string().nullable(),
	email: z.string().nullable(),
	ipAddress: z.string().nullable(),
	userAgent: z.string().nullable(),
	messageCount: z.number(),
	escalatedAt: z.string().nullable(),
	archivedAt: z.string().nullable(),
	resolvedAt: z.string().nullable(),
	rating: z.number().int().min(0).max(5).nullable(),
	// The visitor's account, matched by email, so admins can see restrictions
	// and jump to (or unblock) every organization the visitor belongs to.
	account: z
		.object({
			userId: z.string(),
			email: z.string(),
			status: z.enum(["active", "deactivated"]),
			blockReason: z.string().nullable(),
			risk: accountRiskSchema,
			organizations: z.array(
				z.object({
					id: z.string(),
					name: z.string(),
					kind: z.enum(["default", "chat", "devpass"]),
					plan: z.string(),
					devPlan: z.string(),
					status: z.string().nullable(),
					blockReason: z.string().nullable(),
					riskFlagged: z.boolean(),
					role: z.string(),
				}),
			),
		})
		.nullable(),
	messages: z.array(chatSupportMessageSchema),
});

const chatSupportStatsSchema = z.object({
	totalRatings: z.number(),
	averageRating: z.number().nullable(),
	ratingDistribution: z.record(z.string(), z.number()),
	resolvedCount: z.number(),
	likes: z.number(),
	dislikes: z.number(),
});

const getChatSupportConversations = createRoute({
	method: "get",
	path: "/chat-support-logs",
	request: {
		query: z.object({
			limit: z.coerce.number().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
			search: z.string().optional(),
			archived: z
				.enum(["true", "false"])
				.default("false")
				.transform((v) => v === "true")
				.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: chatSupportConversationsListSchema.openapi({}),
				},
			},
			description: "List of chat support conversations.",
		},
	},
});

admin.openapi(getChatSupportConversations, async (c) => {
	const {
		limit = 50,
		offset = 0,
		search,
		archived = false,
	} = c.req.valid("query");

	const t = tables.chatSupportConversation;
	const mt = tables.chatSupportMessage;

	const conditions = [];
	if (search) {
		const matchingConvIds = db
			.select({ conversationId: mt.conversationId })
			.from(mt)
			.where(sql`${mt.content} ILIKE ${"%" + search + "%"}`)
			.groupBy(mt.conversationId);
		conditions.push(sql`${t.id} IN (${matchingConvIds})`);
	}
	conditions.push(archived ? isNotNull(t.archivedAt) : isNull(t.archivedAt));

	const where = and(...conditions);

	const firstMessageSubquery = db
		.selectDistinctOn([mt.conversationId], {
			conversationId: mt.conversationId,
			content: mt.content,
		})
		.from(mt)
		.orderBy(mt.conversationId, asc(mt.sequence))
		.as("first_msg");

	const [conversations, countResult] = await Promise.all([
		db
			.select({
				id: t.id,
				createdAt: t.createdAt,
				updatedAt: t.updatedAt,
				name: t.name,
				email: t.email,
				ipAddress: t.ipAddress,
				userAgent: t.userAgent,
				messageCount: t.messageCount,
				escalatedAt: t.escalatedAt,
				archivedAt: t.archivedAt,
				resolvedAt: t.resolvedAt,
				rating: t.rating,
				firstMessage: firstMessageSubquery.content,
			})
			.from(t)
			.leftJoin(
				firstMessageSubquery,
				eq(t.id, firstMessageSubquery.conversationId),
			)
			.where(where)
			.orderBy(desc(t.createdAt))
			.limit(limit)
			.offset(offset),
		db
			.select({ count: sql<number>`COUNT(*)`.as("count") })
			.from(t)
			.where(where),
	]);

	return c.json({
		conversations: conversations.map((conv) => ({
			...conv,
			createdAt: conv.createdAt.toISOString(),
			updatedAt: conv.updatedAt.toISOString(),
			escalatedAt: conv.escalatedAt?.toISOString() ?? null,
			archivedAt: conv.archivedAt?.toISOString() ?? null,
			resolvedAt: conv.resolvedAt?.toISOString() ?? null,
			rating: conv.rating ?? null,
			firstMessage: conv.firstMessage ?? null,
		})),
		total: Number(countResult[0]?.count ?? 0),
	});
});

const getChatSupportStats = createRoute({
	method: "get",
	path: "/chat-support-logs/stats",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: chatSupportStatsSchema.openapi({}),
				},
			},
			description: "Aggregate ratings and feedback across all conversations.",
		},
	},
});

admin.openapi(getChatSupportStats, async (c) => {
	const t = tables.chatSupportConversation;
	const mt = tables.chatSupportMessage;

	const [ratingRows, reactionRows] = await Promise.all([
		db
			.select({ rating: t.rating, count: sql<number>`COUNT(*)`.as("count") })
			.from(t)
			.where(isNotNull(t.rating))
			.groupBy(t.rating),
		db
			.select({
				reaction: mt.reaction,
				count: sql<number>`COUNT(*)`.as("count"),
			})
			.from(mt)
			.where(isNotNull(mt.reaction))
			.groupBy(mt.reaction),
	]);

	const ratingDistribution: Record<string, number> = {};
	let totalRatings = 0;
	let ratingSum = 0;
	for (const row of ratingRows) {
		const rating = row.rating ?? 0;
		const count = Number(row.count);
		ratingDistribution[String(rating)] = count;
		totalRatings += count;
		ratingSum += rating * count;
	}

	let likes = 0;
	let dislikes = 0;
	for (const row of reactionRows) {
		if (row.reaction === "like") {
			likes = Number(row.count);
		} else if (row.reaction === "dislike") {
			dislikes = Number(row.count);
		}
	}

	const [resolvedResult] = await db
		.select({ count: sql<number>`COUNT(*)`.as("count") })
		.from(t)
		.where(isNotNull(t.resolvedAt));

	return c.json({
		totalRatings,
		averageRating: totalRatings > 0 ? ratingSum / totalRatings : null,
		ratingDistribution,
		resolvedCount: Number(resolvedResult?.count ?? 0),
		likes,
		dislikes,
	});
});

const getChatSupportReadStatuses = createRoute({
	method: "get",
	path: "/chat-support-logs/read-statuses",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						readStatuses: z.record(z.string(), z.number()),
					}),
				},
			},
			description:
				"Map of conversationId to lastReadMessageCount for the current admin.",
		},
	},
});

admin.openapi(getChatSupportReadStatuses, async (c) => {
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const rt = tables.chatSupportReadStatus;
	const rows = await db
		.select({
			conversationId: rt.conversationId,
			lastReadMessageCount: rt.lastReadMessageCount,
		})
		.from(rt)
		.where(eq(rt.adminUserId, user.id));

	const readStatuses: Record<string, number> = {};
	for (const row of rows) {
		readStatuses[row.conversationId] = row.lastReadMessageCount;
	}

	return c.json({ readStatuses });
});

const getChatSupportConversation = createRoute({
	method: "get",
	path: "/chat-support-logs/{id}",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: chatSupportConversationDetailSchema.openapi({}),
				},
			},
			description: "Single chat support conversation with messages.",
		},
		404: {
			description: "Conversation not found.",
		},
	},
});

async function findChatSupportAccount(
	email: string,
): Promise<z.infer<typeof chatSupportConversationDetailSchema>["account"]> {
	const [user] = await db
		.select({
			id: tables.user.id,
			email: tables.user.email,
			status: tables.user.status,
			blockReason: tables.user.blockReason,
			riskStatus: tables.user.riskStatus,
			riskFlaggedAt: tables.user.riskFlaggedAt,
			riskFlagSource: tables.user.riskFlagSource,
			riskFlagIp: tables.user.riskFlagIp,
			riskFlagDetails: tables.user.riskFlagDetails,
			riskReviewedAt: tables.user.riskReviewedAt,
		})
		.from(tables.user)
		.where(sql`LOWER(${tables.user.email}) = LOWER(${email})`)
		.limit(1);
	if (!user) {
		return null;
	}

	// Owners first, so the visitor's own organization leads the list.
	const organizations = await db
		.select({
			id: tables.organization.id,
			name: tables.organization.name,
			kind: tables.organization.kind,
			plan: tables.organization.plan,
			devPlan: tables.organization.devPlan,
			status: tables.organization.status,
			blockReason: tables.organization.blockReason,
			riskFlagged: tables.organization.riskFlagged,
			role: tables.userOrganization.role,
		})
		.from(tables.userOrganization)
		.innerJoin(
			tables.organization,
			eq(tables.organization.id, tables.userOrganization.organizationId),
		)
		.where(eq(tables.userOrganization.userId, user.id))
		.orderBy(
			sql`CASE ${tables.userOrganization.role} WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END`,
			asc(tables.userOrganization.createdAt),
		);

	return {
		userId: user.id,
		email: user.email,
		status: user.status,
		blockReason: user.blockReason,
		risk: toAccountRisk(user),
		organizations,
	};
}

admin.openapi(getChatSupportConversation, async (c) => {
	const { id } = c.req.valid("param");

	const t = tables.chatSupportConversation;
	const mt = tables.chatSupportMessage;

	const rows = await db
		.select({
			id: t.id,
			createdAt: t.createdAt,
			updatedAt: t.updatedAt,
			name: t.name,
			email: t.email,
			ipAddress: t.ipAddress,
			userAgent: t.userAgent,
			messageCount: t.messageCount,
			escalatedAt: t.escalatedAt,
			archivedAt: t.archivedAt,
			resolvedAt: t.resolvedAt,
			rating: t.rating,
		})
		.from(t)
		.where(eq(t.id, id))
		.limit(1);

	const conversation = rows[0];
	if (!conversation) {
		throw new HTTPException(404, { message: "Conversation not found" });
	}

	const messages = await db
		.select({
			id: mt.id,
			createdAt: mt.createdAt,
			role: mt.role,
			content: mt.content,
			sequence: mt.sequence,
			reaction: mt.reaction,
		})
		.from(mt)
		.where(eq(mt.conversationId, id))
		.orderBy(asc(mt.sequence));

	const account = conversation.email
		? await findChatSupportAccount(conversation.email)
		: null;

	return c.json({
		...conversation,
		createdAt: conversation.createdAt.toISOString(),
		updatedAt: conversation.updatedAt.toISOString(),
		escalatedAt: conversation.escalatedAt?.toISOString() ?? null,
		archivedAt: conversation.archivedAt?.toISOString() ?? null,
		resolvedAt: conversation.resolvedAt?.toISOString() ?? null,
		rating: conversation.rating ?? null,
		account,
		messages: messages.map((m) => ({
			...m,
			createdAt: m.createdAt.toISOString(),
		})),
	});
});

// ── Chat Support Reply ─��────────────────────────────────────────────────────

const replyChatSupportConversation = createRoute({
	method: "post",
	path: "/chat-support-logs/{id}/reply",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						content: z.string().min(1),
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
						success: z.boolean(),
						message: z.string(),
					}),
				},
			},
			description: "Reply sent successfully.",
		},
		404: {
			description: "Conversation not found.",
		},
	},
});

admin.openapi(replyChatSupportConversation, async (c) => {
	const { id } = c.req.valid("param");
	const { content } = c.req.valid("json");

	const t = tables.chatSupportConversation;
	const mt = tables.chatSupportMessage;

	const rows = await db
		.select({
			id: t.id,
			name: t.name,
			email: t.email,
		})
		.from(t)
		.where(eq(t.id, id))
		.limit(1);

	const conversation = rows[0];
	if (!conversation) {
		throw new HTTPException(404, { message: "Conversation not found" });
	}

	await db.transaction(async (tx) => {
		const [updated] = await tx
			.update(t)
			.set({ messageCount: sql`${t.messageCount} + 1` })
			.where(eq(t.id, id))
			.returning({ messageCount: t.messageCount });

		const nextSequence = (updated?.messageCount ?? 1) - 1;

		await tx.insert(mt).values({
			conversationId: id,
			role: "admin",
			content,
			sequence: nextSequence,
		});
	});

	if (conversation.email) {
		const resend = getResendClient();
		if (!resend) {
			return c.json(
				{ success: false, message: "Email service is not configured." },
				200,
			);
		}

		const escapedName = conversation.name ? escapeHtml(conversation.name) : "";
		const escapedContent = escapeHtml(content);

		const { error } = await resend.emails.send({
			from: fromEmail,
			to: [conversation.email],
			replyTo: replyToEmail,
			subject: `Reply to your support conversation — LLM Gateway`,
			html: `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#fff;">
<table role="presentation" style="width:100%;border-collapse:collapse;">
<tr><td align="center" style="padding:40px 20px;">
<table role="presentation" style="max-width:600px;width:100%;border-collapse:collapse;">
<tr><td style="background-color:#000;padding:30px;text-align:center;border-radius:8px 8px 0 0;">
<h1 style="margin:0;color:#fff;font-size:22px;font-weight:600;">LLM Gateway Support</h1>
</td></tr>
<tr><td style="background-color:#f8f9fa;padding:30px;border-radius:0 0 8px 8px;">
<p style="margin:0 0 15px;font-size:16px;color:#333;">Hi${escapedName ? ` ${escapedName}` : ""},</p>
<p style="margin:0 0 15px;font-size:16px;color:#333;">Our team has replied to your support conversation:</p>
<div style="background:#fff;border:1px solid #e9ecef;border-radius:6px;padding:15px;font-size:14px;line-height:1.6;color:#333;white-space:pre-wrap;">${escapedContent}</div>
<p style="margin:20px 0 0;font-size:14px;color:#666;">If you need further help, just reply to this email.</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`.trim(),
		});

		if (error) {
			return c.json(
				{ success: false, message: `Failed to send: ${error.message}` },
				200,
			);
		}
	}

	return c.json({ success: true, message: "Reply sent successfully." });
});

// ── Chat Support Read Status ──────────────────────────────────────────────────

const markChatSupportRead = createRoute({
	method: "post",
	path: "/chat-support-logs/{id}/read",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						messageCount: z.number().int().min(0),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }),
				},
			},
			description: "Conversation marked as read.",
		},
	},
});

admin.openapi(markChatSupportRead, async (c) => {
	const { id } = c.req.valid("param");
	const { messageCount } = c.req.valid("json");
	const user = c.get("user");

	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const rt = tables.chatSupportReadStatus;

	const existing = await db
		.select({ id: rt.id })
		.from(rt)
		.where(and(eq(rt.conversationId, id), eq(rt.adminUserId, user.id)))
		.limit(1);

	if (existing.length > 0) {
		await db
			.update(rt)
			.set({
				lastReadMessageCount: sql<number>`GREATEST(${rt.lastReadMessageCount}, ${messageCount})`,
				readAt: sql<Date>`CASE WHEN ${messageCount} >= ${rt.lastReadMessageCount} THEN NOW() ELSE ${rt.readAt} END`,
			})
			.where(eq(rt.id, existing[0]!.id));
	} else {
		await db.insert(rt).values({
			conversationId: id,
			adminUserId: user.id,
			lastReadMessageCount: messageCount,
		});
	}

	return c.json({ success: true });
});

// ── Delete Chat Support Conversation ──────────────────────────────────────────

const deleteChatSupportConversation = createRoute({
	method: "delete",
	path: "/chat-support-logs/{id}",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Conversation deleted.",
		},
		404: {
			description: "Conversation not found.",
		},
	},
});

admin.openapi(deleteChatSupportConversation, async (c) => {
	const { id } = c.req.valid("param");

	const existing = await db.query.chatSupportConversation.findFirst({
		where: { id: { eq: id } },
	});

	if (!existing) {
		throw new HTTPException(404, { message: "Conversation not found" });
	}

	await db
		.delete(tables.chatSupportConversation)
		.where(eq(tables.chatSupportConversation.id, id));

	return c.json({ success: true });
});

// ── Bulk Delete Chat Support Conversations ────────────────────────────────────

const bulkDeleteChatSupportConversations = createRoute({
	method: "post",
	path: "/chat-support-logs/bulk-delete",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						ids: z.array(z.string()).min(1).max(100),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ deletedCount: z.number() }).openapi({}),
				},
			},
			description: "Conversations deleted.",
		},
	},
});

admin.openapi(bulkDeleteChatSupportConversations, async (c) => {
	const { ids } = c.req.valid("json");

	const deleted = await db
		.delete(tables.chatSupportConversation)
		.where(inArray(tables.chatSupportConversation.id, ids))
		.returning({ id: tables.chatSupportConversation.id });

	return c.json({ deletedCount: deleted.length });
});

// ── Delete Contact Submission ─────────────────────────────────────────────────

const deleteContactSubmission = createRoute({
	method: "delete",
	path: "/contact-submissions/{id}",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Submission deleted.",
		},
		404: {
			description: "Submission not found.",
		},
	},
});

admin.openapi(deleteContactSubmission, async (c) => {
	const { id } = c.req.valid("param");

	const existing = await db.query.enterpriseContactSubmission.findFirst({
		where: { id: { eq: id } },
	});

	if (!existing) {
		throw new HTTPException(404, { message: "Submission not found" });
	}

	await db
		.delete(tables.enterpriseContactSubmission)
		.where(eq(tables.enterpriseContactSubmission.id, id));

	return c.json({ success: true });
});

// ── Archive Contact Submission ────────────────────────────────────────────────

const archiveContactSubmission = createRoute({
	method: "patch",
	path: "/contact-submissions/{id}/archive",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ archived: z.boolean() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Submission archived/unarchived.",
		},
		404: {
			description: "Submission not found.",
		},
	},
});

admin.openapi(archiveContactSubmission, async (c) => {
	const { id } = c.req.valid("param");
	const { archived } = c.req.valid("json");

	const rows = await db
		.update(tables.enterpriseContactSubmission)
		.set({ archivedAt: archived ? new Date() : null })
		.where(eq(tables.enterpriseContactSubmission.id, id))
		.returning();

	if (rows.length === 0) {
		throw new HTTPException(404, { message: "Submission not found" });
	}

	return c.json({ success: true });
});

// ── Provider Listing Requests ─────────────────────────────────────────────────

const providerListingRequestSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	providerName: z.string(),
	email: z.string(),
	url: z.string(),
	termsUrl: z.string().nullable(),
	privacyUrl: z.string().nullable(),
	statusPageUrl: z.string().nullable(),
	country: z.string(),
	complianceSoc2Type2: z.boolean(),
	complianceIso27001: z.boolean(),
	complianceGdpr: z.boolean(),
	dataRetentionDays: z.number().nullable(),
	trainsOnData: z.boolean().nullable(),
	paymentStatus: z.enum(["unpaid", "paid", "refunded"]),
	paidAt: z.string().nullable(),
	ipAddress: z.string().nullable(),
	userAgent: z.string().nullable(),
	spamFilterStatus: z.string(),
	rejectionReason: z.string().nullable(),
	archivedAt: z.string().nullable(),
});

const providerListingRequestsListSchema = z.object({
	requests: z.array(providerListingRequestSchema),
	total: z.number(),
});

const providerListingRequestsSortBySchema = z.enum([
	"createdAt",
	"providerName",
	"email",
	"spamFilterStatus",
]);

const getProviderListingRequests = createRoute({
	method: "get",
	path: "/provider-listing-requests",
	request: {
		query: z.object({
			limit: z.coerce.number().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
			search: z.string().optional(),
			status: z
				.enum(["pending", "rejected", "delivered", "delivery_failed"])
				.optional(),
			sortBy: providerListingRequestsSortBySchema
				.default("createdAt")
				.optional(),
			sortOrder: sortOrderSchema.default("desc").optional(),
			archived: z
				.enum(["true", "false"])
				.default("false")
				.transform((v) => v === "true")
				.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: providerListingRequestsListSchema.openapi({}),
				},
			},
			description: "List of provider listing requests.",
		},
	},
});

admin.openapi(getProviderListingRequests, async (c) => {
	const {
		limit = 50,
		offset = 0,
		search,
		status,
		sortBy = "createdAt",
		sortOrder = "desc",
		archived = false,
	} = c.req.valid("query");

	const t = tables.providerListingRequest;

	const conditions = [];
	if (search) {
		conditions.push(
			or(
				sql`${t.providerName} ILIKE ${"%" + search + "%"}`,
				sql`${t.email} ILIKE ${"%" + search + "%"}`,
				sql`${t.url} ILIKE ${"%" + search + "%"}`,
				sql`${t.country} ILIKE ${"%" + search + "%"}`,
			),
		);
	}
	if (status) {
		conditions.push(eq(t.spamFilterStatus, status));
	}
	conditions.push(archived ? isNotNull(t.archivedAt) : isNull(t.archivedAt));

	const where = and(...conditions);

	const sortColumn = {
		createdAt: t.createdAt,
		providerName: t.providerName,
		email: t.email,
		spamFilterStatus: t.spamFilterStatus,
	}[sortBy];

	const orderFn = sortOrder === "asc" ? asc : desc;

	const [requests, countResult] = await Promise.all([
		db
			.select({
				id: t.id,
				createdAt: t.createdAt,
				providerName: t.providerName,
				email: t.email,
				url: t.url,
				termsUrl: t.termsUrl,
				privacyUrl: t.privacyUrl,
				statusPageUrl: t.statusPageUrl,
				country: t.country,
				complianceSoc2Type2: t.complianceSoc2Type2,
				complianceIso27001: t.complianceIso27001,
				complianceGdpr: t.complianceGdpr,
				dataRetentionDays: t.dataRetentionDays,
				trainsOnData: t.trainsOnData,
				paymentStatus: t.paymentStatus,
				paidAt: t.paidAt,
				ipAddress: t.ipAddress,
				userAgent: t.userAgent,
				spamFilterStatus: t.spamFilterStatus,
				rejectionReason: t.rejectionReason,
				archivedAt: t.archivedAt,
			})
			.from(t)
			.where(where)
			.orderBy(orderFn(sortColumn), asc(t.id))
			.limit(limit)
			.offset(offset),
		db
			.select({ count: sql<number>`COUNT(*)`.as("count") })
			.from(t)
			.where(where),
	]);

	return c.json({
		requests: requests.map((r) => ({
			...r,
			createdAt: r.createdAt.toISOString(),
			paidAt: r.paidAt?.toISOString() ?? null,
			archivedAt: r.archivedAt?.toISOString() ?? null,
		})),
		total: Number(countResult[0]?.count ?? 0),
	});
});

const getProviderListingRequest = createRoute({
	method: "get",
	path: "/provider-listing-requests/{id}",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: providerListingRequestSchema.openapi({}),
				},
			},
			description: "Single provider listing request.",
		},
	},
});

admin.openapi(getProviderListingRequest, async (c) => {
	const { id } = c.req.valid("param");
	const t = tables.providerListingRequest;

	const rows = await db
		.select({
			id: t.id,
			createdAt: t.createdAt,
			providerName: t.providerName,
			email: t.email,
			url: t.url,
			termsUrl: t.termsUrl,
			privacyUrl: t.privacyUrl,
			statusPageUrl: t.statusPageUrl,
			country: t.country,
			complianceSoc2Type2: t.complianceSoc2Type2,
			complianceIso27001: t.complianceIso27001,
			complianceGdpr: t.complianceGdpr,
			dataRetentionDays: t.dataRetentionDays,
			trainsOnData: t.trainsOnData,
			paymentStatus: t.paymentStatus,
			paidAt: t.paidAt,
			ipAddress: t.ipAddress,
			userAgent: t.userAgent,
			spamFilterStatus: t.spamFilterStatus,
			rejectionReason: t.rejectionReason,
			archivedAt: t.archivedAt,
		})
		.from(t)
		.where(eq(t.id, id))
		.limit(1);

	const request = rows[0];
	if (!request) {
		throw new HTTPException(404, { message: "Request not found" });
	}

	return c.json({
		...request,
		createdAt: request.createdAt.toISOString(),
		paidAt: request.paidAt?.toISOString() ?? null,
		archivedAt: request.archivedAt?.toISOString() ?? null,
	});
});

const deleteProviderListingRequest = createRoute({
	method: "delete",
	path: "/provider-listing-requests/{id}",
	request: {
		params: z.object({ id: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Request deleted.",
		},
		404: {
			description: "Request not found.",
		},
	},
});

admin.openapi(deleteProviderListingRequest, async (c) => {
	const { id } = c.req.valid("param");

	const existing = await db.query.providerListingRequest.findFirst({
		where: { id: { eq: id } },
	});

	if (!existing) {
		throw new HTTPException(404, { message: "Request not found" });
	}

	await db
		.delete(tables.providerListingRequest)
		.where(eq(tables.providerListingRequest.id, id));

	return c.json({ success: true });
});

const archiveProviderListingRequest = createRoute({
	method: "patch",
	path: "/provider-listing-requests/{id}/archive",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ archived: z.boolean() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Request archived/unarchived.",
		},
		404: {
			description: "Request not found.",
		},
	},
});

admin.openapi(archiveProviderListingRequest, async (c) => {
	const { id } = c.req.valid("param");
	const { archived } = c.req.valid("json");

	const rows = await db
		.update(tables.providerListingRequest)
		.set({ archivedAt: archived ? new Date() : null })
		.where(eq(tables.providerListingRequest.id, id))
		.returning();

	if (rows.length === 0) {
		throw new HTTPException(404, { message: "Request not found" });
	}

	return c.json({ success: true });
});

// ── Archive Chat Support Conversation ────────────────────────────────────────

const archiveChatSupportConversation = createRoute({
	method: "patch",
	path: "/chat-support-logs/{id}/archive",
	request: {
		params: z.object({ id: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ archived: z.boolean() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ success: z.boolean() }).openapi({}),
				},
			},
			description: "Conversation archived/unarchived.",
		},
		404: {
			description: "Conversation not found.",
		},
	},
});

admin.openapi(archiveChatSupportConversation, async (c) => {
	const { id } = c.req.valid("param");
	const { archived } = c.req.valid("json");

	const rows = await db
		.update(tables.chatSupportConversation)
		.set({ archivedAt: archived ? new Date() : null })
		.where(eq(tables.chatSupportConversation.id, id))
		.returning();

	if (rows.length === 0) {
		throw new HTTPException(404, { message: "Conversation not found" });
	}

	return c.json({ success: true });
});

// ─── Payment Failures ─────────────────────────────────────────────────────────

const paymentFailureSchema = z.object({
	id: z.string(),
	createdAt: z.string().datetime(),
	organizationId: z.string(),
	userEmail: z.string().nullable(),
	amount: z.string().nullable(),
	currency: z.string(),
	declineCode: z.string().nullable(),
	errorCode: z.string().nullable(),
	failureMessage: z.string().nullable(),
	stripePaymentIntentId: z.string().nullable(),
	source: z.string().nullable(),
});

const getPaymentFailures = createRoute({
	method: "get",
	path: "/payment-failures",
	request: {
		query: z.object({
			days: z.coerce.number().int().min(1).max(365).optional(),
			declineCode: z.string().optional(),
			search: z.string().optional(),
			limit: z.coerce.number().int().min(1).max(200).optional(),
			offset: z.coerce.number().int().min(0).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						failures: z.array(
							paymentFailureSchema.extend({
								organizationName: z.string(),
								billingEmail: z.string(),
							}),
						),
						summary: z.object({
							total7d: z.number(),
							total30d: z.number(),
							byDeclineCode: z.array(
								z.object({
									declineCode: z.string().nullable(),
									count: z.number(),
								}),
							),
						}),
						totalCount: z.number(),
					}),
				},
			},
			description: "Payment failures retrieved successfully",
		},
	},
});

admin.openapi(getPaymentFailures, async (c) => {
	const {
		days = 30,
		declineCode,
		search,
		limit: limitNum = 50,
		offset: offsetNum = 0,
	} = c.req.valid("query");

	const MS_PER_DAY = 24 * 60 * 60 * 1000;
	// eslint-disable-next-line no-mixed-operators
	const sinceDate = new Date(Date.now() - days * MS_PER_DAY);
	// eslint-disable-next-line no-mixed-operators
	const since7d = new Date(Date.now() - 7 * MS_PER_DAY);
	// eslint-disable-next-line no-mixed-operators
	const since30d = new Date(Date.now() - 30 * MS_PER_DAY);

	// Base conditions reference only paymentFailure columns (safe without JOIN)
	const baseConditions = [gte(tables.paymentFailure.createdAt, sinceDate)];

	if (declineCode) {
		baseConditions.push(eq(tables.paymentFailure.declineCode, declineCode));
	}

	// Search condition requires the org JOIN (checks both userEmail and billingEmail)
	const searchCondition = search
		? sql`(${tables.paymentFailure.userEmail} ILIKE ${"%" + search + "%"} OR ${tables.organization.billingEmail} ILIKE ${"%" + search + "%"})`
		: undefined;

	const failuresQuery = db
		.select({
			id: tables.paymentFailure.id,
			createdAt: tables.paymentFailure.createdAt,
			organizationId: tables.paymentFailure.organizationId,
			userEmail: tables.paymentFailure.userEmail,
			amount: tables.paymentFailure.amount,
			currency: tables.paymentFailure.currency,
			declineCode: tables.paymentFailure.declineCode,
			errorCode: tables.paymentFailure.errorCode,
			failureMessage: tables.paymentFailure.failureMessage,
			stripePaymentIntentId: tables.paymentFailure.stripePaymentIntentId,
			source: tables.paymentFailure.source,
			organizationName: tables.organization.name,
			billingEmail: tables.organization.billingEmail,
		})
		.from(tables.paymentFailure)
		.innerJoin(
			tables.organization,
			eq(tables.organization.id, tables.paymentFailure.organizationId),
		)
		.where(and(...baseConditions, searchCondition))
		.orderBy(desc(tables.paymentFailure.createdAt))
		.limit(limitNum)
		.offset(offsetNum);

	// Summary counts
	const count7dQuery = db
		.select({ count: sql<number>`COUNT(*)` })
		.from(tables.paymentFailure)
		.where(gte(tables.paymentFailure.createdAt, since7d));

	const count30dQuery = db
		.select({ count: sql<number>`COUNT(*)` })
		.from(tables.paymentFailure)
		.where(gte(tables.paymentFailure.createdAt, since30d));

	const byDeclineCodeQuery = db
		.select({
			declineCode: tables.paymentFailure.declineCode,
			count: sql<number>`COUNT(*)`,
		})
		.from(tables.paymentFailure)
		.where(gte(tables.paymentFailure.createdAt, since30d))
		.groupBy(tables.paymentFailure.declineCode)
		.orderBy(sql`COUNT(*) DESC`);

	// totalCount needs the JOIN when search references org columns
	const totalCountQuery = db
		.select({ count: sql<number>`COUNT(*)` })
		.from(tables.paymentFailure);

	if (searchCondition) {
		totalCountQuery.innerJoin(
			tables.organization,
			eq(tables.organization.id, tables.paymentFailure.organizationId),
		);
	}

	const [
		failures,
		[count7dResult],
		[count30dResult],
		byDeclineCode,
		[totalCountResult],
	] = await Promise.all([
		failuresQuery,
		count7dQuery,
		count30dQuery,
		byDeclineCodeQuery,
		totalCountQuery.where(and(...baseConditions, searchCondition)),
	]);

	return c.json({
		failures,
		summary: {
			total7d: Number(count7dResult?.count ?? 0),
			total30d: Number(count30dResult?.count ?? 0),
			byDeclineCode: byDeclineCode.map((r) => ({
				declineCode: r.declineCode,
				count: Number(r.count),
			})),
		},
		totalCount: Number(totalCountResult?.count ?? 0),
	});
});

// =============================================================================
// DevPass admin routes
// =============================================================================

const devpassTierSchema = z.enum(["lite", "pro", "max", "none"]);
const devpassStatusSchema = z.enum([
	"active",
	"cancelled_pending",
	"expired",
	"churned",
]);

const devpassSubscriberSchema = z.object({
	id: z.string(),
	name: z.string(),
	billingEmail: z.string(),
	ownerUserId: z.string().nullable(),
	ownerName: z.string().nullable(),
	ownerEmail: z.string().nullable(),
	ownerUsername: z.string().nullable(),
	tier: devpassTierSchema,
	pendingTier: devpassTierSchema.nullable(),
	status: devpassStatusSchema,
	hasPaymentIssue: z.boolean(),
	creditsUsed: z.string(),
	creditsLimit: z.string(),
	premiumCreditsUsed: z.string(),
	premiumCreditsLimit: z.string(),
	premiumWeekStart: z.string().nullable(),
	utilizationPct: z.number().nullable(),
	cycleStart: z.string().nullable(),
	cycleDaysIn: z.number().nullable(),
	expiresAt: z.string().nullable(),
	cancelled: z.boolean(),
	mrr: z.number(),
	realCost: z.number(),
	// PAYG overflow state (opt-in): overflow usage is funded by the org's own
	// credit top-ups, so it is split out of the plan-margin math below.
	paygEnabled: z.boolean(),
	paygBalance: z.string(),
	autoTopUpEnabled: z.boolean(),
	// All-time gross `credit_topup` dollars charged (Stripe amount incl fees).
	allTimeTopUps: z.number(),
	// Cycle cost paid from the org's own credits rather than the plan pool:
	// realCost minus the pool draw (devPlanCreditsUsed), floored at 0.
	cycleOverflowCost: z.number(),
	// Plan economics only: tier price minus the pool-funded share of realCost;
	// overflow cost is excluded because its funding (top-ups) is not plan revenue.
	margin: z.number(),
	marginPct: z.number().nullable(),
	allTimeRevenue: z.number(),
	allTimeCost: z.number(),
	allTimeMargin: z.number(),
	subscribedSince: z.string().nullable(),
	tierChanges: z.number(),
	lastPaymentFailureAt: z.string().nullable(),
	createdAt: z.string(),
});

const devpassKpisSchema = z.object({
	activeByTier: z.object({
		lite: z.number(),
		pro: z.number(),
		max: z.number(),
	}),
	totalSubscribers: z.number(),
	totalSubscribersExcludingRefunded: z.number(),
	grossSubscriptionRevenue: z.number(),
	subscriptionRevenueExcludingRefunds: z.number(),
	totalActive: z.number(),
	cancelledPending: z.number(),
	churned: z.number(),
	grossMrr: z.number(),
	committedMrr: z.number(),
	startsThisMonth: z.number(),
	endsThisMonth: z.number(),
	netNewThisMonth: z.number(),
	refundsThisMonth: z.number(),
	refundedAmountThisMonth: z.number(),
	resetPassesSold: z.number(),
	resetPassRevenue: z.number(),
	// Reset Pass sales inside the active subscribers' current billing cycles
	// (net of refunds): the share counted into totalMargin.
	resetPassesSoldCycle: z.number(),
	resetPassRevenueCycle: z.number(),
	// Gateway margin earned on Airside-carrier traffic from DevPass orgs in
	// the current cycles (hourly project rollups). `totalRealCostCycle` is the
	// catalogue price, which still contains this margin, so it is added back.
	gatewayMarginCycle: z.number(),
	// PAYG top-up dollars charged above the credits granted (the platform
	// fee), net of refunds. The credits fund overflow usage 1:1, so the fee is
	// the only top-up money that is margin.
	paygFeeCycle: z.number(),
	paygFeeAllTime: z.number(),
	// PAYG overflow adoption + monetization across active subscribers.
	paygOptedIn: z.number(),
	// Sum of credits balances held by active subscribers (deferred revenue —
	// top-ups charged but not yet spent on overflow usage).
	paygBalanceHeld: z.number(),
	topupRevenueThisMonth: z.number(),
	topupRevenueAllTime: z.number(),
	// Cycle cost across the universe that was paid from org credit balances
	// (not the plan pools); already excluded from totalMargin.
	totalOverflowCostCycle: z.number(),
	weightedAvgUtilization: z.number(),
	totalRealCostCycle: z.number(),
	totalMrrCycle: z.number(),
	// Plan economics only: MRR minus the pool-funded provider cost.
	planMargin: z.number(),
	// planMargin + gatewayMarginCycle + resetPassRevenueCycle + paygFeeCycle.
	totalMargin: z.number(),
	// totalMargin over cycle revenue (MRR + Reset Passes + PAYG fee).
	marginPct: z.number().nullable(),
});

const devpassListSchema = z.object({
	subscribers: z.array(devpassSubscriberSchema),
	total: z.number(),
	limit: z.number(),
	offset: z.number(),
});

const devpassSortBySchema = z.enum([
	"name",
	"billingEmail",
	"tier",
	"createdAt",
	"cycleStart",
	"expiresAt",
	"subscribedSince",
	"utilizationPct",
	"realCost",
	"margin",
	"mrr",
	"creditsUsed",
	"paygBalance",
	"allTimeTopUps",
	"allTimeRevenue",
	"allTimeCost",
	"allTimeMargin",
]);

const devpassUtilizationSchema = z.enum(["low", "healthy", "high", "over"]);

const getDevpassSubscribers = createRoute({
	method: "get",
	path: "/devpass",
	request: {
		query: z.object({
			limit: z.coerce.number().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
			search: z.string().optional(),
			tier: devpassTierSchema.optional(),
			status: devpassStatusSchema.optional(),
			utilization: devpassUtilizationSchema.optional(),
			marginNegative: booleanQueryParam.optional(),
			showChurned: booleanQueryParam.optional(),
			sortBy: devpassSortBySchema.default("subscribedSince").optional(),
			sortOrder: sortOrderSchema.default("desc").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: devpassListSchema.openapi({}),
				},
			},
			description: "List of DevPass subscribers.",
		},
	},
});

// Split out of the list endpoint: the KPI strip aggregates the whole
// subscriber universe and is far slower than one page of rows, so the admin
// page loads the two independently instead of blocking on the sum.
const getDevpassKpis = createRoute({
	method: "get",
	path: "/devpass/kpis",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: devpassKpisSchema.openapi({}),
				},
			},
			description: "DevPass KPI strip across the whole subscriber universe.",
		},
	},
});

const devpassTransactionSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	type: z.string(),
	amount: z.string().nullable(),
	creditAmount: z.string().nullable(),
	currency: z.string(),
	status: z.string(),
	description: z.string().nullable(),
	// The payment a refund reverses, so the two rows can be tied together in
	// the panel. Null on everything else.
	relatedTransactionId: z.string().nullable(),
	// Whether an admin can refund this payment, and how much of it is left.
	// `refundIneligibleReason` is null when `refundable` is true.
	refundable: z.boolean(),
	refundIneligibleReason: z.string().nullable(),
	refundedAmount: z.string(),
	refundableAmount: z.string(),
});

const devpassPaymentFailureSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	amount: z.string().nullable(),
	currency: z.string(),
	declineCode: z.string().nullable(),
	failureMessage: z.string().nullable(),
	source: z.string().nullable(),
});

const devpassResetPassesSchema = z.object({
	lite: z.number(),
	pro: z.number(),
	max: z.number(),
	includedRemaining: z.number(),
});

const devpassDetailSchema = z.object({
	subscriber: devpassSubscriberSchema,
	resetPasses: devpassResetPassesSchema,
	transactions: z.array(devpassTransactionSchema),
	paymentFailures: z.array(devpassPaymentFailureSchema),
});

const getDevpassSubscriber = createRoute({
	method: "get",
	path: "/devpass/{orgId}",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: devpassDetailSchema.openapi({}),
				},
			},
			description: "DevPass subscriber detail.",
		},
		404: {
			description: "Subscriber not found.",
		},
	},
});

// Gift Reset Passes to a DevPass subscriber. Increments the tier-bound
// purchased-pass inventory, so gifted passes behave exactly like bought ones:
// redeemable only while the org is on that tier, surviving plan changes.
const giftResetPassesRoute = createRoute({
	method: "post",
	path: "/devpass/{orgId}/gift-reset-passes",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						tier: z.enum(["lite", "pro", "max"]),
						count: z.number().int().min(1).max(10),
						comment: z.string().max(500).optional(),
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
						message: z.string(),
						resetPasses: z.object({
							lite: z.number(),
							pro: z.number(),
							max: z.number(),
						}),
					}),
				},
			},
			description: "Reset Passes gifted successfully.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Subscriber not found.",
		},
	},
});

// Refund a DevPass payment on behalf of the subscriber. The Stripe refund is
// all this does directly: the `charge.refunded` webhook records the
// `credit_refund` row, deducts top-up credits, claws back an unused Reset Pass,
// and cancels the subscription when a plan payment is refunded in full.
const refundDevpassPaymentRoute = createRoute({
	method: "post",
	path: "/devpass/{orgId}/refund",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						transactionId: z.string(),
						// Omit for a full refund of whatever is left on the payment.
						amount: z.number().positive().optional(),
						reason: z
							.enum(ADMIN_REFUND_REASONS)
							.default("requested_by_customer"),
						comment: z.string().max(500).optional(),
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
						message: z.string(),
						stripeRefundId: z.string(),
						amount: z.string(),
					}),
				},
			},
			description:
				"Refund created; bookkeeping is applied when Stripe confirms via webhook.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Payment is not refundable.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Subscriber or transaction not found.",
		},
	},
});

// Cancel a DevPass subscription on behalf of the subscriber, either at the end
// of the paid period (the default, same as the customer-facing cancel) or
// immediately. Plan state is updated by the resulting Stripe webhook.
const cancelDevpassSubscriptionRoute = createRoute({
	method: "post",
	path: "/devpass/{orgId}/cancel-subscription",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						// Immediate cancellation ends access right away without
						// refunding the current period — pair it with a refund when the
						// customer should get their money back.
						immediate: z.boolean().default(false),
						comment: z.string().max(500).optional(),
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
						message: z.string(),
						immediate: z.boolean(),
						subscriptionId: z.string(),
					}),
				},
			},
			description: "DevPass subscription cancelled.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "No active DevPass subscription.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Subscriber not found.",
		},
	},
});

const devpassTimeseriesPointSchema = z.object({
	date: z.string(),
	revenue: z.number(),
	rawRevenue: z.number(),
	// PAYG overflow top-ups that day (net of top-up refunds). Counted into
	// margin because `cost` includes the overflow usage they fund.
	topupRevenue: z.number(),
	// Net subscription revenue plus net top-ups.
	totalRevenue: z.number(),
	// Subscription and top-up refunds issued that day.
	refunds: z.number(),
	cost: z.number(),
	// Gateway margin on Airside-carrier traffic that day. Added into margin
	// because `cost` is the catalogue price, which still contains it.
	gatewayMargin: z.number(),
	margin: z.number(),
});

const devpassTimeseriesSchema = z.object({
	data: z.array(devpassTimeseriesPointSchema),
	totals: z.object({
		revenue: z.number(),
		rawRevenue: z.number(),
		topupRevenue: z.number(),
		totalRevenue: z.number(),
		refunds: z.number(),
		cost: z.number(),
		gatewayMargin: z.number(),
		margin: z.number(),
		// Provider cost over net subscription revenue (excl top-ups); null
		// when that revenue is not positive.
		usageMultiple: z.number().nullable(),
	}),
	range: z.object({
		from: z.string(),
		to: z.string(),
	}),
});

const getDevpassTimeseries = createRoute({
	method: "get",
	path: "/devpass/timeseries",
	request: {
		query: z.object({
			from: isoDateQuerySchema.optional(),
			to: isoDateQuerySchema.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: devpassTimeseriesSchema.openapi({}),
				},
			},
			description: "DevPass revenue/cost/margin per day.",
		},
	},
});

// Standalone PAYG overflow stats: answers "how much $ did DevPass top-ups
// make" without paying for the full subscriber-list endpoint. Revenue is the
// gross Stripe `amount` (incl processing fees) of `credit_topup` purchases on
// devpass orgs; refunds are `credit_refund` rows whose original transaction is
// such a top-up; net = gross − refunds.
const devpassTopupWindowSchema = z.object({
	gross: z.number(),
	refunds: z.number(),
	net: z.number(),
});

const devpassPaygStatsSchema = z.object({
	// Active subscribers with the overflow opt-in.
	paygOptedIn: z.number(),
	// Credits balances held by active subscribers (deferred revenue).
	paygBalanceHeld: z.number(),
	// Cycle cost across active subscribers paid from org credits, not plans.
	totalOverflowCostCycle: z.number(),
	topups: z.object({
		thisMonth: devpassTopupWindowSchema,
		allTime: devpassTopupWindowSchema,
		// Present when from/to was supplied.
		range: devpassTopupWindowSchema
			.extend({ from: z.string(), to: z.string() })
			.nullable(),
	}),
});

const getDevpassPaygStats = createRoute({
	method: "get",
	path: "/devpass/payg",
	request: {
		query: z.object({
			from: isoDateQuerySchema.optional(),
			to: isoDateQuerySchema.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: devpassPaygStatsSchema.openapi({}),
				},
			},
			description: "DevPass PAYG overflow adoption and top-up revenue.",
		},
	},
});

const devpassUsageRowSchema = z.object({
	id: z.string(),
	requestCount: z.number(),
	totalTokens: z.number(),
	cost: z.number(),
});

const devpassUsageSchema = z.object({
	models: z.array(devpassUsageRowSchema),
	providers: z.array(devpassUsageRowSchema),
	sources: z.array(devpassUsageRowSchema),
	// null when no from/to was supplied (all time).
	range: z
		.object({
			from: z.string(),
			to: z.string(),
		})
		.nullable(),
});

const getDevpassUsage = createRoute({
	method: "get",
	path: "/devpass/usage",
	request: {
		query: z.object({
			from: z.string().optional(),
			to: z.string().optional(),
			limit: z.coerce.number().int().min(1).max(50).default(10).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: devpassUsageSchema.openapi({}),
				},
			},
			description: "DevPass usage breakdown by model, provider, and source.",
		},
	},
});

function tierPriceOf(tier: string): number {
	if (tier === "lite" || tier === "pro" || tier === "max") {
		return DEV_PLAN_PRICES[tier];
	}
	return 0;
}

function deriveStatus(
	tier: string,
	cancelled: boolean,
	expiresAt: Date | null,
	now: Date,
): "active" | "cancelled_pending" | "expired" | "churned" {
	if (tier === "none") {
		return "churned";
	}
	if (expiresAt && expiresAt.getTime() <= now.getTime()) {
		return "expired";
	}
	if (cancelled) {
		return "cancelled_pending";
	}
	return "active";
}

const devpassTierPriceExpr = sql<number>`CASE
	WHEN ${tables.organization.devPlan} = 'lite' THEN ${DEV_PLAN_PRICES.lite}
	WHEN ${tables.organization.devPlan} = 'pro' THEN ${DEV_PLAN_PRICES.pro}
	WHEN ${tables.organization.devPlan} = 'max' THEN ${DEV_PLAN_PRICES.max}
	ELSE 0
END`;

// Active subscriber universe: everything Stripe still counts as active,
// including subs flagged to cancel at period end.
function devpassActiveUniverseWhere() {
	return and(
		eq(tables.organization.kind, "devpass"),
		ne(tables.organization.devPlan, "none"),
		or(
			isNull(tables.organization.devPlanExpiresAt),
			sql`${tables.organization.devPlanExpiresAt} > NOW()`,
		)!,
	);
}

// Real provider cost in the current cycle, per org, plus the derived overflow
// split. Credits-mode cost only: BYOK ("api-keys") usage is paid by the
// customer's own provider key, so it is not a cost we bear and must not
// depress the margin.
function buildDevpassCycleCostExprs() {
	const realCostSub = db
		.select({
			organizationId: tables.project.organizationId,
			realCost:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
					"real_cost",
				),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.project.organizationId, tables.organization.id),
				isNotNull(tables.organization.devPlanBillingCycleStart),
				sql`${projectHourlyStats.hourTimestamp} >= ${tables.organization.devPlanBillingCycleStart}`,
			),
		)
		.groupBy(tables.project.organizationId)
		.as("real_cost_sub");

	const realCostExpr = sql<number>`COALESCE(CAST(${realCostSub.realCost} AS NUMERIC), 0)`;
	// Cycle cost paid from the org's own credits (PAYG overflow) rather than
	// the plan pool. The pool draw this cycle IS devPlanCreditsUsed (the worker
	// increments it only for pool-funded usage, and renewal resets it together
	// with the cycle window realCost is scoped to), so anything above it hit
	// the org's `credits` balance.
	const overflowCostExpr = sql<number>`GREATEST((${realCostExpr}) - CAST(${tables.organization.devPlanCreditsUsed} AS NUMERIC), 0)`;

	return { realCostSub, realCostExpr, overflowCostExpr };
}

// Gateway margin earned on Airside-carrier traffic in the current cycle, per
// org. `providerMarginAmount` is already credits-mode and non-cached only.
function buildDevpassCycleGatewayMarginSub() {
	return db
		.select({
			organizationId: tables.project.organizationId,
			gatewayMargin:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyModelStats.providerMarginAmount} AS NUMERIC)), 0)`.as(
					"gateway_margin",
				),
		})
		.from(projectHourlyModelStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyModelStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.project.organizationId, tables.organization.id),
				isNotNull(tables.organization.devPlanBillingCycleStart),
				sql`${projectHourlyModelStats.hourTimestamp} >= ${tables.organization.devPlanBillingCycleStart}`,
			),
		)
		.groupBy(tables.project.organizationId)
		.as("gateway_margin_sub");
}

// Top-up dollars above the credits granted: the platform fee. A refund row
// stores the gross refunded in `amount` and the credits clawed back as a
// negative `creditAmount`, so the same shape (minus the absolute clawback)
// yields the fee handed back.
const topupFeeExpr = sql`CAST(${tables.transaction.amount} AS NUMERIC) - ABS(COALESCE(CAST(${tables.transaction.creditAmount} AS NUMERIC), 0))`;

admin.openapi(getDevpassSubscribers, async (c) => {
	const query = c.req.valid("query");
	const limit = query.limit ?? 50;
	const offset = query.offset ?? 0;
	const search = query.search;
	const tierFilter = query.tier;
	const statusFilter = query.status;
	const utilizationFilter = query.utilization;
	const marginNegative = query.marginNegative ?? false;
	const showChurned = query.showChurned ?? false;
	const includeChurned = showChurned || statusFilter === "churned";
	const sortBy = query.sortBy ?? "subscribedSince";
	const sortOrder = query.sortOrder ?? "desc";

	const now = new Date();

	const { realCostSub, realCostExpr, overflowCostExpr } =
		buildDevpassCycleCostExprs();

	// Subquery: first dev plan start (subscribedSince) and tier change count.
	// Legacy rows used the generic "subscription_start" type before the
	// dev_plan_* rename, so include both to anchor the correct first date.
	const subscribedSinceSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			firstStart: sql<string>`MIN(${tables.transaction.createdAt})`.as(
				"first_start",
			),
		})
		.from(tables.transaction)
		.where(
			inArray(tables.transaction.type, [
				"dev_plan_start",
				"subscription_start",
			]),
		)
		.groupBy(tables.transaction.organizationId)
		.as("subscribed_since_sub");

	const tierChangesSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			count: sql<number>`COUNT(*)`.as("tier_change_count"),
		})
		.from(tables.transaction)
		.where(
			inArray(tables.transaction.type, [
				"dev_plan_upgrade",
				"dev_plan_downgrade",
			]),
		)
		.groupBy(tables.transaction.organizationId)
		.as("tier_changes_sub");

	const lastPaymentFailureSub = db
		.select({
			organizationId: tables.paymentFailure.organizationId,
			lastFailureAt: sql<string>`MAX(${tables.paymentFailure.createdAt})`.as(
				"last_failure_at",
			),
		})
		.from(tables.paymentFailure)
		.groupBy(tables.paymentFailure.organizationId)
		.as("last_payment_failure_sub");

	const ownerSub = buildOrganizationOwnerSubquery();

	// All-time provider cost per org: every project, every cycle, no status or
	// billing-cycle window. Unlike `realCostSub` (current cycle only) this never
	// collapses to 0 when a renewal advances `devPlanBillingCycleStart` or when
	// the org is blocked/expired, so the admin always sees the true spend.
	// Scoped to personal orgs (DevPass is personal-only) so the aggregation
	// doesn't scan every org's hourly stats.
	const allTimeCostSub = db
		.select({
			organizationId: tables.project.organizationId,
			// Credits-mode cost only — BYOK usage is not a cost we bear.
			cost: sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
				"all_time_cost",
			),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.project.organizationId, tables.organization.id),
				eq(tables.organization.kind, "devpass"),
			),
		)
		.groupBy(tables.project.organizationId)
		.as("all_time_cost_sub");

	// All-time DevPass revenue per org: sum of completed dev plan payments
	// (`amount` = actual dollars paid). Deduplicated by invoice with the same
	// NOT EXISTS guard as the timeseries endpoint — the first invoice of a
	// subscription inserts BOTH a `dev_plan_start` and a `dev_plan_renewal` row,
	// which would otherwise double-count. Scoped to personal orgs so legacy
	// `subscription_*` rows (still written for non-personal org Pro subs) can't
	// be misattributed as DevPass revenue.
	const allTimeRevenueSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			revenue:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"all_time_revenue",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.transaction.organizationId, tables.organization.id),
				eq(tables.organization.kind, "devpass"),
			),
		)
		.where(
			and(
				eq(tables.transaction.status, "completed"),
				inArray(tables.transaction.type, [
					...DEV_PLAN_TX_TYPES,
					...LEGACY_DEV_PLAN_TX_TYPES,
				]),
				firstRowPerInvoiceFilter([
					...DEV_PLAN_TX_TYPES,
					...LEGACY_DEV_PLAN_TX_TYPES,
				]),
			),
		)
		.groupBy(tables.transaction.organizationId)
		.as("all_time_revenue_sub");

	// Refunds against DevPass payments per org, netted out of revenue. Scoped to
	// personal orgs for the same reason as the revenue subquery.
	const allTimeRefundOriginalTx = aliasedTable(
		tables.transaction,
		"all_time_refund_original_tx",
	);
	const allTimeRefundSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			refund:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"all_time_refund",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			allTimeRefundOriginalTx,
			eq(tables.transaction.relatedTransactionId, allTimeRefundOriginalTx.id),
		)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.transaction.organizationId, tables.organization.id),
				eq(tables.organization.kind, "devpass"),
			),
		)
		.where(
			and(
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				or(
					inArray(allTimeRefundOriginalTx.type, [
						...DEV_PLAN_TX_TYPES,
						...LEGACY_DEV_PLAN_TX_TYPES,
					]),
					// PAYG overflow top-up refunds net out of all-time revenue,
					// mirroring the top-up subquery below on the revenue side —
					// so they are restricted to the same rows that subquery sums.
					refundsCountedTopupFilter(
						tables.transaction,
						allTimeRefundOriginalTx,
					),
				)!,
			),
		)
		.groupBy(tables.transaction.organizationId)
		.as("all_time_refund_sub");

	// All-time PAYG overflow top-ups per org: gross `credit_topup` dollars
	// charged (Stripe `amount`, incl processing fees). Cash basis like the
	// other revenue splits — a top-up is revenue when charged, with the unspent
	// remainder visible separately as the org's credits balance.
	const allTimeTopupsSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			topups:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"all_time_topups",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.transaction.organizationId, tables.organization.id),
				eq(tables.organization.kind, "devpass"),
			),
		)
		.where(
			and(
				eq(tables.transaction.status, "completed"),
				eq(tables.transaction.type, "credit_topup"),
				sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
			),
		)
		.groupBy(tables.transaction.organizationId)
		.as("all_time_topups_sub");

	const tierPriceExpr = devpassTierPriceExpr;

	const utilizationExpr = sql<number | null>`CASE
		WHEN CAST(${tables.organization.devPlanCreditsLimit} AS NUMERIC) > 0
		THEN (CAST(${tables.organization.devPlanCreditsUsed} AS NUMERIC)
			/ CAST(${tables.organization.devPlanCreditsLimit} AS NUMERIC)) * 100
		ELSE NULL
	END`;

	// Plan economics only: overflow cost is funded ~1:1 by the org's own
	// top-ups, so counting it against the tier price would understate margin.
	const marginExpr = sql<number>`(${tierPriceExpr}) - ((${realCostExpr}) - (${overflowCostExpr}))`;

	const allTimeCostExpr = sql<number>`COALESCE(CAST(${allTimeCostSub.cost} AS NUMERIC), 0)`;
	const allTimeTopupsExpr = sql<number>`COALESCE(CAST(${allTimeTopupsSub.topups} AS NUMERIC), 0)`;
	// Plan payments + PAYG top-ups, net of refunds against either. allTimeCost
	// includes overflow usage, so the top-ups that funded it must be counted
	// here for allTimeMargin to reconcile.
	const allTimeRevenueExpr = sql<number>`(COALESCE(CAST(${allTimeRevenueSub.revenue} AS NUMERIC), 0) + (${allTimeTopupsExpr}) - COALESCE(CAST(${allTimeRefundSub.refund} AS NUMERIC), 0))`;
	const allTimeMarginExpr = sql<number>`(${allTimeRevenueExpr}) - (${allTimeCostExpr})`;

	const conditions = [];

	// DevPass scope: subscribers (devPlan != 'none') OR (showChurned && has past dev_plan_start).
	// Only personal orgs can hold a DevPass plan — restrict to kind='devpass'
	// so the churned list doesn't surface non-personal "Default Organization"
	// rows that happen to share legacy `subscription_*` history with org Pro.
	conditions.push(eq(tables.organization.kind, "devpass"));
	if (includeChurned) {
		conditions.push(
			or(
				ne(tables.organization.devPlan, "none"),
				isNotNull(subscribedSinceSub.firstStart),
			)!,
		);
	} else {
		conditions.push(ne(tables.organization.devPlan, "none"));
	}

	if (tierFilter) {
		conditions.push(eq(tables.organization.devPlan, tierFilter));
	}

	if (statusFilter === "active") {
		conditions.push(ne(tables.organization.devPlan, "none"));
		conditions.push(eq(tables.organization.devPlanCancelled, false));
		conditions.push(
			or(
				isNull(tables.organization.devPlanExpiresAt),
				sql`${tables.organization.devPlanExpiresAt} > NOW()`,
			)!,
		);
	} else if (statusFilter === "cancelled_pending") {
		conditions.push(ne(tables.organization.devPlan, "none"));
		conditions.push(eq(tables.organization.devPlanCancelled, true));
		conditions.push(
			or(
				isNull(tables.organization.devPlanExpiresAt),
				sql`${tables.organization.devPlanExpiresAt} > NOW()`,
			)!,
		);
	} else if (statusFilter === "expired") {
		conditions.push(ne(tables.organization.devPlan, "none"));
		conditions.push(isNotNull(tables.organization.devPlanExpiresAt));
		conditions.push(sql`${tables.organization.devPlanExpiresAt} <= NOW()`);
	} else if (statusFilter === "churned") {
		conditions.push(eq(tables.organization.devPlan, "none"));
		conditions.push(isNotNull(subscribedSinceSub.firstStart));
	}

	if (utilizationFilter === "low") {
		conditions.push(sql`${utilizationExpr} < 20`);
	} else if (utilizationFilter === "healthy") {
		conditions.push(sql`${utilizationExpr} >= 20 AND ${utilizationExpr} <= 80`);
	} else if (utilizationFilter === "high") {
		conditions.push(sql`${utilizationExpr} > 80 AND ${utilizationExpr} <= 100`);
	} else if (utilizationFilter === "over") {
		conditions.push(sql`${utilizationExpr} > 100`);
	}

	if (marginNegative) {
		conditions.push(sql`${marginExpr} < 0`);
	}

	if (search) {
		const searchLower = search.toLowerCase();
		conditions.push(
			or(
				sql`LOWER(${tables.organization.name}) LIKE ${`%${searchLower}%`}`,
				sql`LOWER(${tables.organization.billingEmail}) LIKE ${`%${searchLower}%`}`,
				sql`${tables.organization.id} LIKE ${`%${search}%`}`,
				sql`LOWER(${ownerSub.userEmail}) LIKE ${`%${searchLower}%`}`,
				sql`LOWER(${ownerSub.userUsername}) LIKE ${`%${searchLower}%`}`,
			)!,
		);
	}

	const whereClause = and(...conditions);

	const orderFn = sortOrder === "asc" ? asc : desc;
	const sortColumnMap = {
		name: tables.organization.name,
		billingEmail: tables.organization.billingEmail,
		tier: tables.organization.devPlan,
		createdAt: tables.organization.createdAt,
		cycleStart: tables.organization.devPlanBillingCycleStart,
		expiresAt: tables.organization.devPlanExpiresAt,
		subscribedSince: sql`${subscribedSinceSub.firstStart}`,
		utilizationPct: sql`${utilizationExpr}`,
		realCost: sql`${realCostExpr}`,
		margin: sql`${marginExpr}`,
		mrr: sql`${tierPriceExpr}`,
		creditsUsed: sql`CAST(${tables.organization.devPlanCreditsUsed} AS NUMERIC)`,
		paygBalance: sql`CAST(${tables.organization.credits} AS NUMERIC)`,
		allTimeTopUps: sql`${allTimeTopupsExpr}`,
		allTimeRevenue: sql`${allTimeRevenueExpr}`,
		allTimeCost: sql`${allTimeCostExpr}`,
		allTimeMargin: sql`${allTimeMarginExpr}`,
	} as const;
	const sortColumn = sortColumnMap[sortBy];

	const baseSelect = db
		.select({
			id: tables.organization.id,
			name: tables.organization.name,
			billingEmail: tables.organization.billingEmail,
			tier: tables.organization.devPlan,
			pendingTier: tables.organization.devPlanPendingTier,
			creditsUsed: tables.organization.devPlanCreditsUsed,
			creditsLimit: tables.organization.devPlanCreditsLimit,
			premiumCreditsUsed: tables.organization.devPlanPremiumCreditsUsed,
			premiumWeekStart: tables.organization.devPlanPremiumWeekStart,
			cycleStart: tables.organization.devPlanBillingCycleStart,
			expiresAt: tables.organization.devPlanExpiresAt,
			cancelled: tables.organization.devPlanCancelled,
			paymentStatus: tables.organization.subscriptionPaymentStatus,
			createdAt: tables.organization.createdAt,
			utilizationPct: utilizationExpr,
			mrr: tierPriceExpr,
			realCost: realCostExpr,
			paygEnabled: tables.organization.devPlanPaygEnabled,
			paygBalance: tables.organization.credits,
			autoTopUpEnabled: tables.organization.autoTopUpEnabled,
			allTimeTopUps: allTimeTopupsExpr,
			cycleOverflowCost: overflowCostExpr,
			margin: marginExpr,
			allTimeRevenue: allTimeRevenueExpr,
			allTimeCost: allTimeCostExpr,
			allTimeMargin: allTimeMarginExpr,
			subscribedSince: subscribedSinceSub.firstStart,
			tierChanges: sql<number>`COALESCE(${tierChangesSub.count}, 0)`,
			lastPaymentFailureAt: lastPaymentFailureSub.lastFailureAt,
			ownerUserId: ownerSub.userId,
			ownerName: ownerSub.userName,
			ownerEmail: ownerSub.userEmail,
			ownerUsername: ownerSub.userUsername,
		})
		.from(tables.organization)
		.leftJoin(
			realCostSub,
			eq(tables.organization.id, realCostSub.organizationId),
		)
		.leftJoin(
			subscribedSinceSub,
			eq(tables.organization.id, subscribedSinceSub.organizationId),
		)
		.leftJoin(
			tierChangesSub,
			eq(tables.organization.id, tierChangesSub.organizationId),
		)
		.leftJoin(
			lastPaymentFailureSub,
			eq(tables.organization.id, lastPaymentFailureSub.organizationId),
		)
		.leftJoin(ownerSub, eq(tables.organization.id, ownerSub.organizationId))
		.leftJoin(
			allTimeCostSub,
			eq(tables.organization.id, allTimeCostSub.organizationId),
		)
		.leftJoin(
			allTimeRevenueSub,
			eq(tables.organization.id, allTimeRevenueSub.organizationId),
		)
		.leftJoin(
			allTimeRefundSub,
			eq(tables.organization.id, allTimeRefundSub.organizationId),
		)
		.leftJoin(
			allTimeTopupsSub,
			eq(tables.organization.id, allTimeTopupsSub.organizationId),
		);

	// Total count with same filters
	const countSelect = db
		.select({ count: sql<number>`COUNT(*)` })
		.from(tables.organization)
		.leftJoin(
			realCostSub,
			eq(tables.organization.id, realCostSub.organizationId),
		)
		.leftJoin(
			subscribedSinceSub,
			eq(tables.organization.id, subscribedSinceSub.organizationId),
		)
		.leftJoin(
			tierChangesSub,
			eq(tables.organization.id, tierChangesSub.organizationId),
		)
		.leftJoin(
			lastPaymentFailureSub,
			eq(tables.organization.id, lastPaymentFailureSub.organizationId),
		)
		.leftJoin(ownerSub, eq(tables.organization.id, ownerSub.organizationId));

	const [rows, [countRow]] = await Promise.all([
		baseSelect
			.where(whereClause)
			.orderBy(orderFn(sortColumn), asc(tables.organization.id))
			.limit(limit)
			.offset(offset),
		countSelect.where(whereClause),
	]);
	const total = Number(countRow?.count ?? 0);

	const subscribers = rows.map((row) => {
		const tier = row.tier;
		const cancelled = row.cancelled;
		const expiresAt = row.expiresAt;
		const status = deriveStatus(tier, cancelled, expiresAt, now);

		const cycleStart = row.cycleStart;
		const cycleDaysIn = cycleStart
			? Math.max(
					0,
					Math.floor(
						(now.getTime() - cycleStart.getTime()) / (1000 * 60 * 60 * 24),
					),
				)
			: null;

		const utilizationPctRaw = row.utilizationPct;
		const utilizationPct =
			utilizationPctRaw === null || utilizationPctRaw === undefined
				? null
				: Number(utilizationPctRaw);

		const lastPaymentFailureAt = row.lastPaymentFailureAt
			? new Date(row.lastPaymentFailureAt).toISOString()
			: null;
		const hasPaymentIssue = row.paymentStatus === "past_due";

		const mrrNum = Number(row.mrr ?? 0);
		const marginNum = Number(row.margin ?? 0);
		const marginPct = mrrNum > 0 ? (marginNum / mrrNum) * 100 : null;

		const premiumCreditsLimitNum =
			tier === "none"
				? 0
				: getDevPlanPremiumWeeklyLimit(tier as DevPlanTier, row.creditsLimit);
		const premiumWeekStart = row.premiumWeekStart
			? new Date(row.premiumWeekStart).toISOString()
			: null;

		return {
			id: row.id,
			name: row.name,
			billingEmail: row.billingEmail,
			ownerUserId: row.ownerUserId ?? null,
			ownerName: row.ownerName ?? null,
			ownerEmail: row.ownerEmail ?? null,
			ownerUsername: row.ownerUsername ?? null,
			tier,
			pendingTier: row.pendingTier ?? null,
			status,
			hasPaymentIssue,
			creditsUsed: String(row.creditsUsed),
			creditsLimit: String(row.creditsLimit),
			premiumCreditsUsed: String(row.premiumCreditsUsed ?? "0"),
			premiumCreditsLimit: String(premiumCreditsLimitNum),
			premiumWeekStart,
			utilizationPct,
			cycleStart: cycleStart ? cycleStart.toISOString() : null,
			cycleDaysIn,
			expiresAt: expiresAt ? expiresAt.toISOString() : null,
			cancelled,
			mrr: mrrNum,
			realCost: Number(row.realCost ?? 0),
			paygEnabled: row.paygEnabled,
			paygBalance: String(row.paygBalance ?? "0"),
			autoTopUpEnabled: row.autoTopUpEnabled,
			allTimeTopUps: Number(row.allTimeTopUps ?? 0),
			cycleOverflowCost: Number(row.cycleOverflowCost ?? 0),
			margin: marginNum,
			marginPct,
			allTimeRevenue: Number(row.allTimeRevenue ?? 0),
			allTimeCost: Number(row.allTimeCost ?? 0),
			allTimeMargin: Number(row.allTimeMargin ?? 0),
			subscribedSince: row.subscribedSince
				? new Date(row.subscribedSince).toISOString()
				: null,
			tierChanges: Number(row.tierChanges ?? 0),
			lastPaymentFailureAt,
			createdAt: row.createdAt.toISOString(),
		};
	});

	return c.json({
		subscribers,
		total,
		limit,
		offset,
	});
});

admin.openapi(getDevpassKpis, async (c) => {
	const now = new Date();
	const monthStart = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);

	const { realCostSub, overflowCostExpr } = buildDevpassCycleCostExprs();
	const gatewayMarginSub = buildDevpassCycleGatewayMarginSub();

	// Transactions booked inside each active subscriber's current billing
	// cycle: the window the cycle cost and MRR are scoped to.
	const inCurrentCycle = and(
		devpassActiveUniverseWhere(),
		isNotNull(tables.organization.devPlanBillingCycleStart),
		sql`${tables.transaction.createdAt} >= ${tables.organization.devPlanBillingCycleStart}`,
	)!;

	const refundOriginalTx = aliasedTable(
		tables.transaction,
		"refund_original_tx",
	);
	const topupFeeRefundOriginalTx = aliasedTable(
		tables.transaction,
		"topup_fee_refund_original_tx",
	);
	const resetPassRefundOriginalTx = aliasedTable(
		tables.transaction,
		"reset_pass_refund_original_tx",
	);
	const subscriberStartTx = aliasedTable(
		tables.transaction,
		"subscriber_start_tx",
	);
	const subscriberRefundTx = aliasedTable(
		tables.transaction,
		"subscriber_refund_tx",
	);
	const subscriberRefundOriginalTx = aliasedTable(
		tables.transaction,
		"subscriber_refund_original_tx",
	);
	const subscriberPaymentTypes = [
		...DEV_PLAN_SUBSCRIPTION_TX_TYPES,
		"subscription_start",
	] as const;

	const subscriberStartsSub = db
		.select({ organizationId: subscriberStartTx.organizationId })
		.from(subscriberStartTx)
		.where(
			and(
				eq(subscriberStartTx.status, "completed"),
				inArray(subscriberStartTx.type, [
					"dev_plan_start",
					"subscription_start",
				]),
			),
		)
		.groupBy(subscriberStartTx.organizationId)
		.as("subscriber_starts");
	const subscriberPaymentsSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			grossRevenue:
				sql<string>`SUM(CAST(${tables.transaction.amount} AS NUMERIC))`.as(
					"gross_subscription_revenue",
				),
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.status, "completed"),
				inArray(tables.transaction.type, subscriberPaymentTypes),
				isNotNull(tables.transaction.amount),
				sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
				firstRowPerInvoiceFilter(subscriberPaymentTypes),
			),
		)
		.groupBy(tables.transaction.organizationId)
		.as("subscriber_payments");
	const subscriberRefundsSub = db
		.select({
			organizationId: subscriberRefundTx.organizationId,
			refundedAmount:
				sql<string>`SUM(CAST(${subscriberRefundTx.amount} AS NUMERIC))`.as(
					"subscriber_refunded_amount",
				),
		})
		.from(subscriberRefundTx)
		.innerJoin(
			subscriberRefundOriginalTx,
			eq(
				subscriberRefundTx.relatedTransactionId,
				subscriberRefundOriginalTx.id,
			),
		)
		.where(
			and(
				inArray(subscriberRefundTx.type, [...REFUND_TRANSACTION_TYPES]),
				eq(subscriberRefundTx.status, "completed"),
				isNotNull(subscriberRefundTx.amount),
				sql`CAST(${subscriberRefundTx.amount} AS NUMERIC) > 0`,
				eq(
					subscriberRefundOriginalTx.organizationId,
					subscriberRefundTx.organizationId,
				),
				eq(subscriberRefundOriginalTx.status, "completed"),
				inArray(subscriberRefundOriginalTx.type, subscriberPaymentTypes),
				isNotNull(subscriberRefundOriginalTx.amount),
				sql`CAST(${subscriberRefundOriginalTx.amount} AS NUMERIC) > 0`,
			),
		)
		.groupBy(subscriberRefundTx.organizationId)
		.as("subscriber_refunds");

	// Every KPI is an independent aggregate over the same universe, so they run
	// concurrently rather than serially.
	const [
		activeRows,
		[subscriberCountsRow],
		[churnedRow],
		[startsRow],
		[endsRow],
		[refundsRow],
		[resetPassRow],
		[resetPassRefundRow],
		[utilRow],
		[universeRow],
		[topupRevenueRow],
		[topupFeeRefundRow],
	] = await Promise.all([
		// KPI strip — counts the full active subscriber base, matching Stripe's
		// "active" filter which includes cancel-at-period-end subs until the period
		// actually ends. `grossMrr` is the Stripe-aligned figure (what will be
		// invoiced this period). `committedMrr` excludes subs flagged to cancel,
		// representing the forward-looking MRR after impending churn lands.
		db
			.select({
				tier: tables.organization.devPlan,
				cancelled: tables.organization.devPlanCancelled,
				count: sql<number>`COUNT(*)`,
			})
			.from(tables.organization)
			.where(devpassActiveUniverseWhere())
			.groupBy(
				tables.organization.devPlan,
				tables.organization.devPlanCancelled,
			),
		// Historical subscribers must have both a completed plan start and a
		// completed, positive plan payment. The secondary count drops anyone with
		// a completed refund against one of those payments.
		db
			.select({
				total: sql<number>`COUNT(*)`,
				excludingRefunded: sql<number>`COUNT(*) FILTER (WHERE ${subscriberRefundsSub.organizationId} IS NULL)`,
				grossRevenue: sql<string>`COALESCE(SUM(CAST(${subscriberPaymentsSub.grossRevenue} AS NUMERIC)), 0)`,
				revenueExcludingRefunds: sql<string>`GREATEST(
						COALESCE(SUM(CAST(${subscriberPaymentsSub.grossRevenue} AS NUMERIC)), 0)
						- COALESCE(SUM(CAST(${subscriberRefundsSub.refundedAmount} AS NUMERIC)), 0),
						0
					)`,
			})
			.from(tables.organization)
			.innerJoin(
				subscriberStartsSub,
				eq(tables.organization.id, subscriberStartsSub.organizationId),
			)
			.innerJoin(
				subscriberPaymentsSub,
				eq(tables.organization.id, subscriberPaymentsSub.organizationId),
			)
			.leftJoin(
				subscriberRefundsSub,
				eq(tables.organization.id, subscriberRefundsSub.organizationId),
			)
			.where(eq(tables.organization.kind, "devpass")),
		db
			.select({
				count: sql<number>`COUNT(DISTINCT ${tables.transaction.organizationId})`,
			})
			.from(tables.transaction)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					eq(tables.organization.kind, "devpass"),
					eq(tables.transaction.type, "dev_plan_start"),
					eq(tables.organization.devPlan, "none"),
				),
			),
		db
			.select({ count: sql<number>`COUNT(*)` })
			.from(tables.transaction)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					eq(tables.organization.kind, "devpass"),
					eq(tables.transaction.type, "dev_plan_start"),
					gte(tables.transaction.createdAt, monthStart),
				),
			),
		db
			.select({ count: sql<number>`COUNT(*)` })
			.from(tables.transaction)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					eq(tables.organization.kind, "devpass"),
					inArray(tables.transaction.type, ["dev_plan_cancel", "dev_plan_end"]),
					gte(tables.transaction.createdAt, monthStart),
				),
			),
		// Refunds this month for DevPass transactions. Mirrors the timeseries
		// refund query (joins refund rows to their original tx and filters
		// to dev plan types, plus legacy subscription_* rows on DevPass orgs) but
		// aggregates to a single month total so the KPI strip reflects refund
		// activity that the snapshot-based MRR cards can't show.
		db
			.select({
				count: sql<number>`COUNT(*)`,
				total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
			})
			.from(tables.transaction)
			.innerJoin(
				refundOriginalTx,
				eq(tables.transaction.relatedTransactionId, refundOriginalTx.id),
			)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
					eq(tables.transaction.status, "completed"),
					gte(tables.transaction.createdAt, monthStart),
					eq(tables.organization.kind, "devpass"),
					inArray(refundOriginalTx.type, [
						...DEV_PLAN_TX_TYPES,
						...LEGACY_DEV_PLAN_TX_TYPES,
					]),
				),
			),
		// All-time Reset Pass sales on DevPass orgs. These are one-time
		// PaymentIntent purchases (no invoice), so no invoice dedup is needed;
		// revenue is netted against completed refunds whose original transaction
		// is a Reset Pass purchase, mirroring the all-time revenue subquery.
		db
			.select({
				count: sql<number>`COUNT(*)`,
				total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
				countCycle: sql<number>`COUNT(*) FILTER (WHERE ${inCurrentCycle})`,
				totalCycle: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)) FILTER (WHERE ${inCurrentCycle}), 0)`,
			})
			.from(tables.transaction)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					eq(tables.transaction.type, "dev_plan_reset_pass"),
					eq(tables.transaction.status, "completed"),
					eq(tables.organization.kind, "devpass"),
				),
			),
		db
			.select({
				total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
				totalCycle: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)) FILTER (WHERE ${inCurrentCycle}), 0)`,
			})
			.from(tables.transaction)
			.innerJoin(
				resetPassRefundOriginalTx,
				eq(
					tables.transaction.relatedTransactionId,
					resetPassRefundOriginalTx.id,
				),
			)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
					eq(tables.transaction.status, "completed"),
					eq(tables.organization.kind, "devpass"),
					eq(resetPassRefundOriginalTx.type, "dev_plan_reset_pass"),
				),
			),
		// Weighted utilization across active subscribers
		db
			.select({
				totalUsed: sql<string>`COALESCE(SUM(CAST(${tables.organization.devPlanCreditsUsed} AS NUMERIC)), 0)`,
				totalLimit: sql<string>`COALESCE(SUM(CAST(${tables.organization.devPlanCreditsLimit} AS NUMERIC)), 0)`,
			})
			.from(tables.organization)
			.where(devpassActiveUniverseWhere()),
		// Cycle-windowed totals across the active subscriber universe (not paginated)
		db
			.select({
				totalCost: sql<string>`COALESCE(SUM(CAST(${realCostSub.realCost} AS NUMERIC)), 0)`,
				totalMrr: sql<string>`COALESCE(SUM(${devpassTierPriceExpr}), 0)`,
				totalOverflow: sql<string>`COALESCE(SUM(${overflowCostExpr}), 0)`,
				totalGatewayMargin: sql<string>`COALESCE(SUM(CAST(${gatewayMarginSub.gatewayMargin} AS NUMERIC)), 0)`,
				paygOptedIn: sql<number>`COUNT(*) FILTER (WHERE ${tables.organization.devPlanPaygEnabled})`,
				paygBalanceHeld: sql<string>`COALESCE(SUM(CAST(${tables.organization.credits} AS NUMERIC)), 0)`,
			})
			.from(tables.organization)
			.leftJoin(
				realCostSub,
				eq(tables.organization.id, realCostSub.organizationId),
			)
			.leftJoin(
				gatewayMarginSub,
				eq(tables.organization.id, gatewayMarginSub.organizationId),
			)
			.where(devpassActiveUniverseWhere()),
		// PAYG overflow top-up revenue on devpass orgs (gross Stripe amount),
		// plus the fee share of it (gross minus credits granted).
		db
			.select({
				allTime: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
				thisMonth: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)) FILTER (WHERE ${tables.transaction.createdAt} >= ${monthStart}), 0)`,
				feeAllTime: sql<string>`COALESCE(SUM(${topupFeeExpr}), 0)`,
				feeCycle: sql<string>`COALESCE(SUM(${topupFeeExpr}) FILTER (WHERE ${inCurrentCycle}), 0)`,
			})
			.from(tables.transaction)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					eq(tables.transaction.type, "credit_topup"),
					eq(tables.transaction.status, "completed"),
					eq(tables.organization.kind, "devpass"),
					sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
				),
			),
		// Fee handed back with top-up refunds.
		db
			.select({
				feeAllTime: sql<string>`COALESCE(SUM(${topupFeeExpr}), 0)`,
				feeCycle: sql<string>`COALESCE(SUM(${topupFeeExpr}) FILTER (WHERE ${inCurrentCycle}), 0)`,
			})
			.from(tables.transaction)
			.innerJoin(
				topupFeeRefundOriginalTx,
				eq(
					tables.transaction.relatedTransactionId,
					topupFeeRefundOriginalTx.id,
				),
			)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
					eq(tables.transaction.status, "completed"),
					eq(tables.organization.kind, "devpass"),
					refundsCountedTopupFilter(
						tables.transaction,
						topupFeeRefundOriginalTx,
					),
				),
			),
	]);

	const activeByTier = { lite: 0, pro: 0, max: 0 };
	const cancellingByTier = { lite: 0, pro: 0, max: 0 };
	for (const r of activeRows) {
		const tierKey = r.tier as keyof typeof activeByTier;
		if (tierKey in activeByTier) {
			const n = Number(r.count);
			activeByTier[tierKey] += n;
			if (r.cancelled) {
				cancellingByTier[tierKey] += n;
			}
		}
	}
	const totalActive = activeByTier.lite + activeByTier.pro + activeByTier.max;
	const liteMrr = activeByTier.lite * DEV_PLAN_PRICES.lite;
	const proMrr = activeByTier.pro * DEV_PLAN_PRICES.pro;
	const maxMrr = activeByTier.max * DEV_PLAN_PRICES.max;
	const grossMrr = liteMrr + proMrr + maxMrr;
	const cancellingLiteMrr = cancellingByTier.lite * DEV_PLAN_PRICES.lite;
	const cancellingProMrr = cancellingByTier.pro * DEV_PLAN_PRICES.pro;
	const cancellingMaxMrr = cancellingByTier.max * DEV_PLAN_PRICES.max;
	const cancellingMrr = cancellingLiteMrr + cancellingProMrr + cancellingMaxMrr;
	const committedMrr = grossMrr - cancellingMrr;
	const cancelledPending =
		cancellingByTier.lite + cancellingByTier.pro + cancellingByTier.max;

	const startsThisMonth = Number(startsRow?.count ?? 0);
	const endsThisMonth = Number(endsRow?.count ?? 0);
	const resetPassRevenue =
		Number(resetPassRow?.total ?? 0) - Number(resetPassRefundRow?.total ?? 0);
	const resetPassRevenueCycle =
		Number(resetPassRow?.totalCycle ?? 0) -
		Number(resetPassRefundRow?.totalCycle ?? 0);
	const paygFeeCycle =
		Number(topupRevenueRow?.feeCycle ?? 0) -
		Number(topupFeeRefundRow?.feeCycle ?? 0);
	const paygFeeAllTime =
		Number(topupRevenueRow?.feeAllTime ?? 0) -
		Number(topupFeeRefundRow?.feeAllTime ?? 0);

	const totalUsed = Number(utilRow?.totalUsed ?? 0);
	const totalLimit = Number(utilRow?.totalLimit ?? 0);
	const weightedAvgUtilization =
		totalLimit > 0 ? (totalUsed / totalLimit) * 100 : 0;

	const totalRealCostCycle = Number(universeRow?.totalCost ?? 0);
	const totalMrrCycle = Number(universeRow?.totalMrr ?? 0);
	const totalOverflowCostCycle = Number(universeRow?.totalOverflow ?? 0);
	const gatewayMarginCycle = Number(universeRow?.totalGatewayMargin ?? 0);
	// Plan economics: overflow cost is funded by the orgs' own top-ups, so it
	// doesn't count against plan MRR.
	const planMargin =
		totalMrrCycle - (totalRealCostCycle - totalOverflowCostCycle);
	// Everything else DevPass earns in the same cycles: the Airside margin
	// hidden inside the catalogue-priced cost, Reset Pass sales, and the fee
	// share of PAYG top-ups.
	const totalMargin =
		planMargin + gatewayMarginCycle + resetPassRevenueCycle + paygFeeCycle;
	const cycleRevenue = totalMrrCycle + resetPassRevenueCycle + paygFeeCycle;

	return c.json({
		activeByTier,
		totalSubscribers: Number(subscriberCountsRow?.total ?? 0),
		totalSubscribersExcludingRefunded: Number(
			subscriberCountsRow?.excludingRefunded ?? 0,
		),
		grossSubscriptionRevenue: Number(subscriberCountsRow?.grossRevenue ?? 0),
		subscriptionRevenueExcludingRefunds: Number(
			subscriberCountsRow?.revenueExcludingRefunds ?? 0,
		),
		totalActive,
		cancelledPending,
		churned: Number(churnedRow?.count ?? 0),
		grossMrr,
		committedMrr,
		startsThisMonth,
		endsThisMonth,
		netNewThisMonth: startsThisMonth - endsThisMonth,
		refundsThisMonth: Number(refundsRow?.count ?? 0),
		refundedAmountThisMonth: Number(refundsRow?.total ?? 0),
		resetPassesSold: Number(resetPassRow?.count ?? 0),
		resetPassRevenue,
		resetPassesSoldCycle: Number(resetPassRow?.countCycle ?? 0),
		resetPassRevenueCycle,
		gatewayMarginCycle,
		paygFeeCycle,
		paygFeeAllTime,
		paygOptedIn: Number(universeRow?.paygOptedIn ?? 0),
		paygBalanceHeld: Number(universeRow?.paygBalanceHeld ?? 0),
		topupRevenueThisMonth: Number(topupRevenueRow?.thisMonth ?? 0),
		topupRevenueAllTime: Number(topupRevenueRow?.allTime ?? 0),
		totalOverflowCostCycle,
		weightedAvgUtilization,
		totalRealCostCycle,
		totalMrrCycle,
		planMargin,
		totalMargin,
		marginPct: cycleRevenue > 0 ? (totalMargin / cycleRevenue) * 100 : null,
	});
});

// Registered before the `/devpass/{orgId}` handler below: Hono matches routes
// in registration order, so the literal `/devpass/timeseries` path must be
// declared first or it would be captured as `orgId="timeseries"` and 404.
admin.openapi(getDevpassTimeseries, async (c) => {
	const query = c.req.valid("query");
	const now = new Date();

	// Resolve range. When no from/to is provided, default to all-time
	// (anchored to the earliest dev plan start, falling back to today).
	// Scoped to DevPass orgs (kind = 'devpass') so legacy `subscription_start`
	// rows written before the dev_plan_* rename also extend the chart range,
	// while org Pro `subscription_*` rows are excluded.
	let startDate: Date;
	let endDate: Date;
	if (query.from && query.to) {
		({ startDate, endDate } = parseIsoDayRange(query.from, query.to));
		assertDailySeriesSpan(startDate, endDate);
	} else {
		const [oldest] = await db
			.select({
				minDate: sql<string>`MIN(${tables.transaction.createdAt})`.as(
					"min_date",
				),
			})
			.from(tables.transaction)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					eq(tables.organization.kind, "devpass"),
					inArray(tables.transaction.type, [
						"dev_plan_start",
						"subscription_start",
					]),
				),
			);
		startDate = oldest?.minDate ? new Date(oldest.minDate) : now;
		startDate.setUTCHours(0, 0, 0, 0);
		endDate = new Date(now);
		endDate.setUTCHours(23, 59, 59, 999);
	}

	if (endDate.getTime() < startDate.getTime()) {
		endDate = new Date(startDate);
		endDate.setUTCHours(23, 59, 59, 999);
	}

	// Revenue per day from completed DevPass transactions. Joins organization
	// and scopes to kind = 'devpass' so legacy `subscription_*` rows are counted
	// only on DevPass orgs (where they are pre-rename dev plan rows, not org Pro).
	// Sums `amount` (actual dollars paid) — `creditAmount` is the credits
	// granted (price × DEV_PLAN_CREDITS_MULTIPLIER) and would over-report
	// revenue, and is null on legacy `subscription_*` rows so they would
	// otherwise contribute nothing.
	//
	// Deduplicated by (stripe_invoice_id, organization_id): the FIRST invoice
	// of every subscription triggers BOTH `checkout.session.completed` (which
	// inserts `dev_plan_start`) AND `invoice.payment_succeeded` (which then
	// inserts `dev_plan_renewal`) for the same invoice. Without this NOT
	// EXISTS guard the initial payment is counted twice. Race orderings can
	// also produce a `subscription_start` paired with a `dev_plan_start` for
	// the same invoice on personal orgs. We keep the earliest row per invoice
	// (tie-broken by id) so each Stripe invoice contributes exactly once.
	const revenuePerDayQuery = db
		.select({
			date: sql<string>`DATE(${tables.transaction.createdAt})`.as("date"),
			total:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.transaction.status, "completed"),
				gte(tables.transaction.createdAt, startDate),
				lte(tables.transaction.createdAt, endDate),
				eq(tables.organization.kind, "devpass"),
				inArray(tables.transaction.type, [
					...DEV_PLAN_TX_TYPES,
					...LEGACY_DEV_PLAN_TX_TYPES,
				]),
				firstRowPerInvoiceFilter([
					...DEV_PLAN_TX_TYPES,
					...LEGACY_DEV_PLAN_TX_TYPES,
				]),
			),
		)
		.groupBy(sql`DATE(${tables.transaction.createdAt})`)
		.orderBy(asc(sql`DATE(${tables.transaction.createdAt})`));

	// Refunds per day for DevPass transactions. Refund rows store the
	// refunded amount as a positive `amount` and link back via
	// `relatedTransactionId`. Net them out of revenue when the refunded
	// transaction was a dev plan or (legacy + personal org) subscription row.
	const originalTx = aliasedTable(tables.transaction, "original_tx");
	const refundsPerDayQuery = db
		.select({
			date: sql<string>`DATE(${tables.transaction.createdAt})`.as("date"),
			total:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			originalTx,
			eq(tables.transaction.relatedTransactionId, originalTx.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				gte(tables.transaction.createdAt, startDate),
				lte(tables.transaction.createdAt, endDate),
				eq(tables.organization.kind, "devpass"),
				inArray(originalTx.type, [
					...DEV_PLAN_TX_TYPES,
					...LEGACY_DEV_PLAN_TX_TYPES,
				]),
			),
		)
		.groupBy(sql`DATE(${tables.transaction.createdAt})`)
		.orderBy(asc(sql`DATE(${tables.transaction.createdAt})`));

	// PAYG overflow top-ups per day (gross), net of top-up refunds below.
	const topupsPerDayQuery = db
		.select({
			date: sql<string>`DATE(${tables.transaction.createdAt})`.as("date"),
			total:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.transaction.type, "credit_topup"),
				eq(tables.transaction.status, "completed"),
				gte(tables.transaction.createdAt, startDate),
				lte(tables.transaction.createdAt, endDate),
				eq(tables.organization.kind, "devpass"),
				sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
			),
		)
		.groupBy(sql`DATE(${tables.transaction.createdAt})`)
		.orderBy(asc(sql`DATE(${tables.transaction.createdAt})`));

	const topupRefundOriginalTx = aliasedTable(
		tables.transaction,
		"topup_refund_original_tx",
	);
	const topupRefundsPerDayQuery = db
		.select({
			date: sql<string>`DATE(${tables.transaction.createdAt})`.as("date"),
			total:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			topupRefundOriginalTx,
			eq(tables.transaction.relatedTransactionId, topupRefundOriginalTx.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				gte(tables.transaction.createdAt, startDate),
				lte(tables.transaction.createdAt, endDate),
				eq(tables.organization.kind, "devpass"),
				refundsCountedTopupFilter(tables.transaction, topupRefundOriginalTx),
			),
		)
		.groupBy(sql`DATE(${tables.transaction.createdAt})`)
		.orderBy(asc(sql`DATE(${tables.transaction.createdAt})`));

	// Provider cost per day for projects belonging to DevPass orgs
	// (kind = 'devpass'), which is stable across the subscription lifecycle so
	// churned orgs (devPlan = 'none') are still included without reconstructing
	// daily plan membership.
	const costPerDayQuery = db
		.select({
			date: sql<string>`DATE(${projectHourlyStats.hourTimestamp})`.as("date"),
			// Credits-mode cost only — BYOK usage is not a cost we bear.
			total:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(
			and(
				gte(projectHourlyStats.hourTimestamp, startDate),
				lte(projectHourlyStats.hourTimestamp, endDate),
				eq(tables.organization.kind, "devpass"),
			),
		)
		.groupBy(sql`DATE(${projectHourlyStats.hourTimestamp})`)
		.orderBy(asc(sql`DATE(${projectHourlyStats.hourTimestamp})`));

	// Gateway margin per day on Airside-carrier traffic from DevPass orgs.
	const gatewayMarginPerDayQuery = db
		.select({
			date: sql<string>`DATE(${projectHourlyModelStats.hourTimestamp})`.as(
				"date",
			),
			total:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyModelStats.providerMarginAmount} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(projectHourlyModelStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyModelStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(
			and(
				gte(projectHourlyModelStats.hourTimestamp, startDate),
				lte(projectHourlyModelStats.hourTimestamp, endDate),
				eq(tables.organization.kind, "devpass"),
			),
		)
		.groupBy(sql`DATE(${projectHourlyModelStats.hourTimestamp})`)
		.orderBy(asc(sql`DATE(${projectHourlyModelStats.hourTimestamp})`));

	const [
		revenuePerDay,
		refundsPerDay,
		topupsPerDay,
		topupRefundsPerDay,
		costPerDay,
		gatewayMarginPerDay,
	] = await Promise.all([
		revenuePerDayQuery,
		refundsPerDayQuery,
		topupsPerDayQuery,
		topupRefundsPerDayQuery,
		costPerDayQuery,
		gatewayMarginPerDayQuery,
	]);

	const revenueMap = new Map<string, number>();
	for (const row of revenuePerDay) {
		revenueMap.set(row.date, Number(row.total));
	}
	const refundMap = new Map<string, number>();
	for (const row of refundsPerDay) {
		refundMap.set(row.date, Number(row.total));
	}
	const topupMap = new Map<string, number>();
	for (const row of topupsPerDay) {
		topupMap.set(row.date, Number(row.total));
	}
	const topupRefundMap = new Map<string, number>();
	for (const row of topupRefundsPerDay) {
		topupRefundMap.set(row.date, Number(row.total));
	}
	const costMap = new Map<string, number>();
	for (const row of costPerDay) {
		costMap.set(row.date, Number(row.total));
	}
	const gatewayMarginMap = new Map<string, number>();
	for (const row of gatewayMarginPerDay) {
		gatewayMarginMap.set(row.date, Number(row.total));
	}

	const data: Array<{
		date: string;
		revenue: number;
		rawRevenue: number;
		topupRevenue: number;
		totalRevenue: number;
		refunds: number;
		cost: number;
		gatewayMargin: number;
		margin: number;
	}> = [];

	const cursor = new Date(
		Date.UTC(
			startDate.getUTCFullYear(),
			startDate.getUTCMonth(),
			startDate.getUTCDate(),
		),
	);
	const lastDay = Date.UTC(
		endDate.getUTCFullYear(),
		endDate.getUTCMonth(),
		endDate.getUTCDate(),
	);

	let totalRevenue = 0;
	let totalRawRevenue = 0;
	let totalTopupRevenue = 0;
	let totalRefunds = 0;
	let totalCost = 0;
	let totalGatewayMargin = 0;

	// `rawRevenue` is the gross amount collected from dev plan payments that
	// day; `revenue` nets refunds out of it. `topupRevenue` is PAYG overflow
	// top-ups net of their refunds — counted into margin because `cost`
	// includes the overflow usage those top-ups fund. `gatewayMargin` is added
	// back because `cost` is the catalogue price, which still contains the
	// Airside margin. Margin stays net-based.
	while (cursor.getTime() <= lastDay) {
		const iso = cursor.toISOString().slice(0, 10);
		const rawRevenue = revenueMap.get(iso) ?? 0;
		const planRefunds = refundMap.get(iso) ?? 0;
		const topupRefunds = topupRefundMap.get(iso) ?? 0;
		const revenue = rawRevenue - planRefunds;
		const topupRevenue = (topupMap.get(iso) ?? 0) - topupRefunds;
		const refunds = planRefunds + topupRefunds;
		const cost = costMap.get(iso) ?? 0;
		const gatewayMargin = gatewayMarginMap.get(iso) ?? 0;
		const margin = revenue + topupRevenue + gatewayMargin - cost;
		data.push({
			date: iso,
			revenue,
			rawRevenue,
			topupRevenue,
			totalRevenue: revenue + topupRevenue,
			refunds,
			cost,
			gatewayMargin,
			margin,
		});
		totalRevenue += revenue;
		totalRawRevenue += rawRevenue;
		totalTopupRevenue += topupRevenue;
		totalRefunds += refunds;
		totalCost += cost;
		totalGatewayMargin += gatewayMargin;
		cursor.setUTCDate(cursor.getUTCDate() + 1);
	}

	return c.json({
		data,
		totals: {
			revenue: totalRevenue,
			rawRevenue: totalRawRevenue,
			topupRevenue: totalTopupRevenue,
			totalRevenue: totalRevenue + totalTopupRevenue,
			refunds: totalRefunds,
			cost: totalCost,
			gatewayMargin: totalGatewayMargin,
			margin: totalRevenue + totalTopupRevenue + totalGatewayMargin - totalCost,
			usageMultiple: totalRevenue > 0 ? totalCost / totalRevenue : null,
		},
		range: {
			from: startDate.toISOString().slice(0, 10),
			to: endDate.toISOString().slice(0, 10),
		},
	});
});

admin.openapi(getDevpassPaygStats, async (c) => {
	const query = c.req.valid("query");
	const now = new Date();
	const monthStart = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);

	const range =
		query.from && query.to ? parseIsoDayRange(query.from, query.to) : null;
	const hasRange = range !== null;
	const rangeStart = range?.startDate ?? null;
	const rangeEnd = range?.endDate ?? null;

	// Adoption, balances, and cycle overflow across active subscribers.
	// Mirrors the KPI strip on /admin/devpass (same universe filter and
	// overflow derivation) without the rest of that endpoint's queries.
	const paygRealCostSub = db
		.select({
			organizationId: tables.project.organizationId,
			realCost:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
					"payg_real_cost",
				),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.project.organizationId, tables.organization.id),
				isNotNull(tables.organization.devPlanBillingCycleStart),
				sql`${projectHourlyStats.hourTimestamp} >= ${tables.organization.devPlanBillingCycleStart}`,
			),
		)
		.groupBy(tables.project.organizationId)
		.as("payg_real_cost_sub");

	const paygOverflowExpr = sql<string>`GREATEST(COALESCE(CAST(${paygRealCostSub.realCost} AS NUMERIC), 0) - CAST(${tables.organization.devPlanCreditsUsed} AS NUMERIC), 0)`;

	const [universeRow] = await db
		.select({
			paygOptedIn: sql<number>`COUNT(*) FILTER (WHERE ${tables.organization.devPlanPaygEnabled})`,
			paygBalanceHeld: sql<string>`COALESCE(SUM(CAST(${tables.organization.credits} AS NUMERIC)), 0)`,
			totalOverflow: sql<string>`COALESCE(SUM(${paygOverflowExpr}), 0)`,
		})
		.from(tables.organization)
		.leftJoin(
			paygRealCostSub,
			eq(tables.organization.id, paygRealCostSub.organizationId),
		)
		.where(
			and(
				eq(tables.organization.kind, "devpass"),
				ne(tables.organization.devPlan, "none"),
				or(
					isNull(tables.organization.devPlanExpiresAt),
					sql`${tables.organization.devPlanExpiresAt} > NOW()`,
				)!,
			),
		);

	// Gross top-ups by window. Refund reversals are negative same-type rows
	// and excluded by the positive-amount filter; explicit refunds are netted
	// from the query below instead.
	const amountExpr = sql`CAST(${tables.transaction.amount} AS NUMERIC)`;
	const [grossRow] = await db
		.select({
			allTime: sql<string>`COALESCE(SUM(${amountExpr}), 0)`,
			thisMonth: sql<string>`COALESCE(SUM(${amountExpr}) FILTER (WHERE ${tables.transaction.createdAt} >= ${monthStart.toISOString()}), 0)`,
			range: hasRange
				? sql<string>`COALESCE(SUM(${amountExpr}) FILTER (WHERE ${tables.transaction.createdAt} >= ${rangeStart?.toISOString()} AND ${tables.transaction.createdAt} <= ${rangeEnd?.toISOString()}), 0)`
				: sql<string>`0`,
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.transaction.type, "credit_topup"),
				eq(tables.transaction.status, "completed"),
				eq(tables.organization.kind, "devpass"),
				sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
			),
		);

	const paygRefundOriginalTx = aliasedTable(
		tables.transaction,
		"payg_refund_original_tx",
	);
	const [refundRow] = await db
		.select({
			allTime: sql<string>`COALESCE(SUM(${amountExpr}), 0)`,
			thisMonth: sql<string>`COALESCE(SUM(${amountExpr}) FILTER (WHERE ${tables.transaction.createdAt} >= ${monthStart.toISOString()}), 0)`,
			range: hasRange
				? sql<string>`COALESCE(SUM(${amountExpr}) FILTER (WHERE ${tables.transaction.createdAt} >= ${rangeStart?.toISOString()} AND ${tables.transaction.createdAt} <= ${rangeEnd?.toISOString()}), 0)`
				: sql<string>`0`,
		})
		.from(tables.transaction)
		.innerJoin(
			paygRefundOriginalTx,
			eq(tables.transaction.relatedTransactionId, paygRefundOriginalTx.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				eq(tables.organization.kind, "devpass"),
				refundsCountedTopupFilter(tables.transaction, paygRefundOriginalTx),
			),
		);

	const window = (gross: number, refunds: number) => ({
		gross,
		refunds,
		net: gross - refunds,
	});

	return c.json({
		paygOptedIn: Number(universeRow?.paygOptedIn ?? 0),
		paygBalanceHeld: Number(universeRow?.paygBalanceHeld ?? 0),
		totalOverflowCostCycle: Number(universeRow?.totalOverflow ?? 0),
		topups: {
			thisMonth: window(
				Number(grossRow?.thisMonth ?? 0),
				Number(refundRow?.thisMonth ?? 0),
			),
			allTime: window(
				Number(grossRow?.allTime ?? 0),
				Number(refundRow?.allTime ?? 0),
			),
			range:
				hasRange && rangeStart && rangeEnd
					? {
							from: rangeStart.toISOString().slice(0, 10),
							to: rangeEnd.toISOString().slice(0, 10),
							...window(
								Number(grossRow?.range ?? 0),
								Number(refundRow?.range ?? 0),
							),
						}
					: null,
		},
	});
});

admin.openapi(getDevpassUsage, async (c) => {
	const query = c.req.valid("query");
	const limit = query.limit ?? 10;

	// No from/to means all time; the admin page always sends a window by
	// default and only omits it when "All time" is picked explicitly. A lone
	// bound is rejected rather than silently widening to all time.
	if (Boolean(query.from) !== Boolean(query.to)) {
		throw new HTTPException(400, {
			message: "Both from and to are required to narrow the usage window",
		});
	}
	let startDate: Date | null = null;
	let endDate: Date | null = null;
	if (query.from && query.to) {
		startDate = new Date(query.from + "T00:00:00.000Z");
		endDate = new Date(query.to + "T23:59:59.999Z");
		if (endDate.getTime() < startDate.getTime()) {
			endDate = new Date(startDate);
			endDate.setUTCHours(23, 59, 59, 999);
		}
	}

	// Filter: only DevPass orgs (kind = 'devpass'). Stable across the
	// subscription lifecycle, so churned orgs (devPlan = 'none') stay included.
	const devpassOrgFilter = eq(tables.organization.kind, "devpass");

	// Models + providers: use the per-project hourly model aggregator so the
	// dashboard reads from rollups instead of the raw `log` table. Joins
	// project -> organization to restrict to DevPass orgs.
	const projectModelWhere = and(
		startDate
			? gte(projectHourlyModelStats.hourTimestamp, startDate)
			: undefined,
		endDate ? lte(projectHourlyModelStats.hourTimestamp, endDate) : undefined,
		devpassOrgFilter,
	);

	const modelRows = await db
		.select({
			id: projectHourlyModelStats.usedModel,
			requestCount:
				sql<number>`COALESCE(SUM(${projectHourlyModelStats.requestCount}), 0)`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC)), 0)`.as(
					"total_tokens",
				),
			cost: sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`.as(
				"cost",
			),
		})
		.from(projectHourlyModelStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyModelStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(projectModelWhere)
		.groupBy(projectHourlyModelStats.usedModel)
		.orderBy(
			desc(
				sql`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`,
			),
		)
		.limit(limit);

	const providerRows = await db
		.select({
			id: projectHourlyModelStats.usedProvider,
			requestCount:
				sql<number>`COALESCE(SUM(${projectHourlyModelStats.requestCount}), 0)`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC)), 0)`.as(
					"total_tokens",
				),
			cost: sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`.as(
				"cost",
			),
		})
		.from(projectHourlyModelStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyModelStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(projectModelWhere)
		.groupBy(projectHourlyModelStats.usedProvider)
		.orderBy(
			desc(
				sql`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`,
			),
		)
		.limit(limit);

	// Sources: use the per-project hourly source aggregator so the breakdown
	// is scoped to DevPass orgs (joins project -> organization), instead of the
	// cross-org globalSourceStats table.
	const projectSourceWhere = and(
		startDate
			? gte(projectHourlySourceStats.hourTimestamp, startDate)
			: undefined,
		endDate ? lte(projectHourlySourceStats.hourTimestamp, endDate) : undefined,
		devpassOrgFilter,
	);

	const sourceRows = await db
		.select({
			id: projectHourlySourceStats.source,
			requestCount:
				sql<number>`COALESCE(SUM(${projectHourlySourceStats.requestCount}), 0)`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`COALESCE(SUM(CAST(${projectHourlySourceStats.totalTokens} AS NUMERIC)), 0)`.as(
					"total_tokens",
				),
			cost: sql<number>`COALESCE(SUM(cast(${projectHourlySourceStats.cost} as double precision)), 0)`.as(
				"cost",
			),
		})
		.from(projectHourlySourceStats)
		.innerJoin(
			tables.project,
			eq(projectHourlySourceStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(projectSourceWhere)
		.groupBy(projectHourlySourceStats.source)
		.orderBy(
			desc(
				sql`COALESCE(SUM(cast(${projectHourlySourceStats.cost} as double precision)), 0)`,
			),
		)
		.limit(limit);

	const mapRow = (r: {
		id: string | null;
		requestCount: number;
		totalTokens: number;
		cost: number;
	}) => ({
		id: r.id ?? "unknown",
		requestCount: Number(r.requestCount),
		totalTokens: Number(r.totalTokens),
		cost: Number(r.cost),
	});

	return c.json({
		models: modelRows.map(mapRow),
		providers: providerRows.map(mapRow),
		sources: sourceRows.map(mapRow),
		range:
			startDate && endDate
				? {
						from: startDate.toISOString().slice(0, 10),
						to: endDate.toISOString().slice(0, 10),
					}
				: null,
	});
});

admin.openapi(getDevpassSubscriber, async (c) => {
	const { orgId } = c.req.valid("param");
	const now = new Date();

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId }, kind: { eq: "devpass" } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Subscriber not found" });
	}

	const ownerQuery = db
		.select({
			userId: tables.user.id,
			userName: tables.user.name,
			userEmail: tables.user.email,
			userUsername: tables.user.username,
		})
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.userOrganization.userId, tables.user.id))
		.where(
			and(
				eq(tables.userOrganization.organizationId, orgId),
				eq(tables.userOrganization.role, "owner"),
			),
		)
		.limit(1);

	const firstStartQuery = db
		.select({
			firstStart: sql<string>`MIN(${tables.transaction.createdAt})`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				inArray(tables.transaction.type, [
					"dev_plan_start",
					"subscription_start",
				]),
			),
		);

	const tierChangesQuery = db
		.select({
			count: sql<number>`COUNT(*)`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				inArray(tables.transaction.type, [
					"dev_plan_upgrade",
					"dev_plan_downgrade",
				]),
			),
		);

	const realCostQuery = org.devPlanBillingCycleStart
		? db
				.select({
					total: sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`,
				})
				.from(projectHourlyStats)
				.innerJoin(
					tables.project,
					eq(projectHourlyStats.projectId, tables.project.id),
				)
				.where(
					and(
						eq(tables.project.organizationId, orgId),
						gte(projectHourlyStats.hourTimestamp, org.devPlanBillingCycleStart),
					),
				)
		: Promise.resolve([{ total: "0" }]);

	// All-time figures: never windowed on the (resettable) billing cycle and
	// never gated on plan status, so a blocked/expired/renewed org still shows
	// its true lifetime spend and margin. Mirrors the timeseries definitions —
	// revenue is the sum of completed dev plan payments (deduped by invoice,
	// refunds netted), cost is every project's provider cost. The org lookup
	// above is restricted to kind='devpass', so legacy `subscription_*` rows
	// are always DevPass revenue here.
	const allTimeRevenueTypes = [
		...DEV_PLAN_TX_TYPES,
		...LEGACY_DEV_PLAN_TX_TYPES,
	];
	const allTimeCostQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`,
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.where(eq(tables.project.organizationId, orgId));

	const allTimeRevenueQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				eq(tables.transaction.status, "completed"),
				inArray(tables.transaction.type, allTimeRevenueTypes),
				firstRowPerInvoiceFilter([
					...DEV_PLAN_TX_TYPES,
					...LEGACY_DEV_PLAN_TX_TYPES,
				]),
			),
		);

	// PAYG overflow top-ups (gross Stripe amount, cash basis) — counted into
	// all-time revenue because allTimeCost includes the overflow usage they
	// funded. Mirrors the list endpoint's allTimeTopupsSub.
	const allTimeTopupsQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				eq(tables.transaction.type, "credit_topup"),
				eq(tables.transaction.status, "completed"),
				sql`CAST(${tables.transaction.amount} AS NUMERIC) > 0`,
			),
		);

	const detailRefundOriginalTx = aliasedTable(
		tables.transaction,
		"detail_refund_original_tx",
	);
	const allTimeRefundQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.innerJoin(
			detailRefundOriginalTx,
			eq(tables.transaction.relatedTransactionId, detailRefundOriginalTx.id),
		)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				or(
					inArray(detailRefundOriginalTx.type, allTimeRevenueTypes),
					// Top-up refunds net out of revenue like the top-ups counted
					// in, so they match the same rows allTimeTopUps sums.
					refundsCountedTopupFilter(tables.transaction, detailRefundOriginalTx),
				)!,
			),
		);

	const lastFailureQuery = db
		.select({
			lastFailureAt: sql<string>`MAX(${tables.paymentFailure.createdAt})`,
		})
		.from(tables.paymentFailure)
		.where(eq(tables.paymentFailure.organizationId, orgId));

	const transactionsQuery = db
		.select({
			id: tables.transaction.id,
			createdAt: tables.transaction.createdAt,
			type: tables.transaction.type,
			amount: tables.transaction.amount,
			creditAmount: tables.transaction.creditAmount,
			currency: tables.transaction.currency,
			status: tables.transaction.status,
			description: tables.transaction.description,
			relatedTransactionId: tables.transaction.relatedTransactionId,
			stripePaymentIntentId: tables.transaction.stripePaymentIntentId,
			stripeInvoiceId: tables.transaction.stripeInvoiceId,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				inArray(tables.transaction.type, [
					"dev_plan_start",
					"dev_plan_upgrade",
					"dev_plan_downgrade",
					"dev_plan_cancel",
					"dev_plan_resume",
					"dev_plan_end",
					"dev_plan_renewal",
					"dev_plan_reset_pass",
					"dev_plan_reset_pass_gift",
					"dev_plan_reset_pass_reward",
					// PAYG overflow top-ups are DevPass billing events too.
					"credit_topup",
					// Money and credits going back out. Without `credit_refund` a
					// refunded payment reads as a charge that was never reversed —
					// the refund exists only as a badge on the original row — and
					// gifted or manually paid credits appear from nowhere.
					"credit_refund",
					"subscription_refund",
					"credit_gift",
					"credit_manual_payment",
					// Legacy types — pre dev_plan_* rename, still in DB for older
					// dev plan subscribers; without these their history reads as empty.
					"subscription_start",
					"subscription_cancel",
					"subscription_end",
				]),
			),
		)
		.orderBy(desc(tables.transaction.createdAt))
		.limit(100);

	const paymentFailuresQuery = db
		.select({
			id: tables.paymentFailure.id,
			createdAt: tables.paymentFailure.createdAt,
			amount: tables.paymentFailure.amount,
			currency: tables.paymentFailure.currency,
			declineCode: tables.paymentFailure.declineCode,
			failureMessage: tables.paymentFailure.failureMessage,
			source: tables.paymentFailure.source,
		})
		.from(tables.paymentFailure)
		.where(eq(tables.paymentFailure.organizationId, orgId))
		.orderBy(desc(tables.paymentFailure.createdAt))
		.limit(50);

	// Without a current tier, eligibility hinges on a historical start; settle
	// it before the detail queries so a former non-subscriber gets a plain 404.
	const firstStartRows = org.devPlan === "none" ? await firstStartQuery : null;
	if (firstStartRows && !firstStartRows[0]?.firstStart) {
		throw new HTTPException(404, { message: "Subscriber not found" });
	}

	const [
		owner,
		[firstStartRow],
		[tierChangesRow],
		[realCostRow],
		[allTimeCostRow],
		[allTimeRevenueRow],
		[allTimeTopupsRow],
		[allTimeRefundRow],
		[lastFailureRow],
		transactions,
		paymentFailures,
	] = await Promise.all([
		ownerQuery,
		firstStartRows ?? firstStartQuery,
		tierChangesQuery,
		realCostQuery,
		allTimeCostQuery,
		allTimeRevenueQuery,
		allTimeTopupsQuery,
		allTimeRefundQuery,
		lastFailureQuery,
		transactionsQuery,
		paymentFailuresQuery,
	]);

	const realCost = Number(realCostRow?.total ?? 0);
	const mrr = tierPriceOf(org.devPlan);
	// Cycle cost above the plan-pool draw was paid from the org's own credits
	// (PAYG overflow) and is funded by its top-ups, so plan margin only counts
	// the pool-funded share. Mirrors the list endpoint's overflowCostExpr.
	const cycleOverflowCost = Math.max(
		0,
		realCost - Number(org.devPlanCreditsUsed ?? 0),
	);
	const margin = mrr - (realCost - cycleOverflowCost);
	const allTimeCost = Number(allTimeCostRow?.total ?? 0);
	const allTimeTopUps = Number(allTimeTopupsRow?.total ?? 0);
	const allTimeRevenue =
		Number(allTimeRevenueRow?.total ?? 0) +
		allTimeTopUps -
		Number(allTimeRefundRow?.total ?? 0);
	const allTimeMargin = allTimeRevenue - allTimeCost;

	const status = deriveStatus(
		org.devPlan,
		org.devPlanCancelled,
		org.devPlanExpiresAt,
		now,
	);
	const utilizationPct =
		Number(org.devPlanCreditsLimit) > 0
			? (Number(org.devPlanCreditsUsed) / Number(org.devPlanCreditsLimit)) * 100
			: null;
	const cycleDaysIn = org.devPlanBillingCycleStart
		? Math.max(
				0,
				Math.floor(
					(now.getTime() - org.devPlanBillingCycleStart.getTime()) /
						(1000 * 60 * 60 * 24),
				),
			)
		: null;

	const hasPaymentIssue = org.subscriptionPaymentStatus === "past_due";

	const marginPct = mrr > 0 ? (margin / mrr) * 100 : null;

	const premiumCreditsLimitNum =
		org.devPlan === "none"
			? 0
			: getDevPlanPremiumWeeklyLimit(
					org.devPlan as DevPlanTier,
					org.devPlanCreditsLimit,
				);

	const subscriber = {
		id: org.id,
		name: org.name,
		billingEmail: org.billingEmail,
		ownerUserId: owner[0]?.userId ?? null,
		ownerName: owner[0]?.userName ?? null,
		ownerEmail: owner[0]?.userEmail ?? null,
		ownerUsername: owner[0]?.userUsername ?? null,
		tier: org.devPlan,
		pendingTier: org.devPlanPendingTier ?? null,
		status,
		hasPaymentIssue,
		creditsUsed: String(org.devPlanCreditsUsed),
		creditsLimit: String(org.devPlanCreditsLimit),
		premiumCreditsUsed: String(org.devPlanPremiumCreditsUsed ?? "0"),
		premiumCreditsLimit: String(premiumCreditsLimitNum),
		premiumWeekStart: org.devPlanPremiumWeekStart
			? org.devPlanPremiumWeekStart.toISOString()
			: null,
		utilizationPct,
		cycleStart: org.devPlanBillingCycleStart
			? org.devPlanBillingCycleStart.toISOString()
			: null,
		cycleDaysIn,
		expiresAt: org.devPlanExpiresAt ? org.devPlanExpiresAt.toISOString() : null,
		cancelled: org.devPlanCancelled,
		mrr,
		realCost,
		paygEnabled: org.devPlanPaygEnabled,
		paygBalance: String(org.credits ?? "0"),
		autoTopUpEnabled: org.autoTopUpEnabled,
		allTimeTopUps,
		cycleOverflowCost,
		margin,
		marginPct,
		allTimeRevenue,
		allTimeCost,
		allTimeMargin,
		subscribedSince: firstStartRow?.firstStart
			? new Date(firstStartRow.firstStart).toISOString()
			: null,
		tierChanges: Number(tierChangesRow?.count ?? 0),
		lastPaymentFailureAt: lastFailureRow?.lastFailureAt
			? new Date(lastFailureRow.lastFailureAt).toISOString()
			: null,
		createdAt: org.createdAt.toISOString(),
	};

	// Refunds already issued against those payments, so the panel can show what
	// is left to refund instead of offering a button that Stripe would reject.
	const refundedByTransactionId = await sumRefundsByTransaction(
		orgId,
		transactions.map((t) => t.id),
	);
	const refundOriginalsById = await loadRefundOriginals(transactions, orgId);

	return c.json({
		subscriber,
		resetPasses: {
			lite: org.devPlanResetPassesLite,
			pro: org.devPlanResetPassesPro,
			max: org.devPlanResetPassesMax,
			includedRemaining:
				org.devPlan === "none"
					? 0
					: getIncludedResetPassesRemaining(
							org.devPlan as DevPlanTier,
							org.devPlanIncludedResetPassesUsed,
						),
		},
		transactions: transactions.map((t) => {
			const refundability = computeAdminRefundability({
				transaction: t,
				refundedAmount: refundedByTransactionId.get(t.id) ?? new Decimal(0),
			});
			return {
				id: t.id,
				createdAt: t.createdAt.toISOString(),
				type: t.type,
				amount: t.amount ?? null,
				creditAmount: t.creditAmount ?? null,
				currency: t.currency,
				status: t.status,
				description: describeTransaction(t, refundOriginalsById),
				relatedTransactionId: t.relatedTransactionId ?? null,
				refundable: refundability.refundable,
				refundIneligibleReason: refundability.reason,
				refundedAmount: refundability.refundedAmount,
				refundableAmount: refundability.refundableAmount,
			};
		}),
		paymentFailures: paymentFailures.map((p) => ({
			id: p.id,
			createdAt: p.createdAt.toISOString(),
			amount: p.amount ?? null,
			currency: p.currency,
			declineCode: p.declineCode ?? null,
			failureMessage: p.failureMessage ?? null,
			source: p.source ?? null,
		})),
	});
});

admin.openapi(giftResetPassesRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { tier, count, comment } = c.req.valid("json");

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId }, kind: { eq: "devpass" } },
	});

	if (!org || org.status === "deleted") {
		throw new HTTPException(404, { message: "Subscriber not found" });
	}

	const base = `${count}× ${tier} Reset Pass${count === 1 ? "" : "es"} gifted by Administrator`;
	const description = comment ? `${base}: ${comment}` : base;

	const { transactionId, resetPasses } = await db.transaction(async (tx) => {
		const [txn] = await tx
			.insert(tables.transaction)
			.values({
				organizationId: orgId,
				type: "dev_plan_reset_pass_gift",
				currency: "USD",
				status: "completed",
				description,
			})
			.returning({ id: tables.transaction.id });

		const [updatedOrg] = await tx
			.update(tables.organization)
			.set(
				tier === "lite"
					? {
							devPlanResetPassesLite: sql`${tables.organization.devPlanResetPassesLite} + ${count}`,
						}
					: tier === "pro"
						? {
								devPlanResetPassesPro: sql`${tables.organization.devPlanResetPassesPro} + ${count}`,
							}
						: {
								devPlanResetPassesMax: sql`${tables.organization.devPlanResetPassesMax} + ${count}`,
							},
			)
			.where(eq(tables.organization.id, orgId))
			.returning({
				lite: tables.organization.devPlanResetPassesLite,
				pro: tables.organization.devPlanResetPassesPro,
				max: tables.organization.devPlanResetPassesMax,
			});

		return { transactionId: txn.id, resetPasses: updatedOrg };
	});

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "dev_plan.reset_pass_gift",
		resourceType: "organization",
		resourceId: orgId,
		metadata: {
			tier,
			count,
			comment,
			transactionId,
		},
	});

	return c.json({
		message: "Reset Passes gifted successfully",
		resetPasses,
	});
});

admin.openapi(refundDevpassPaymentRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { transactionId, amount, reason, comment } = c.req.valid("json");

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId }, kind: { eq: "devpass" } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Subscriber not found" });
	}

	const transaction = await db.query.transaction.findFirst({
		where: { id: { eq: transactionId }, organizationId: { eq: orgId } },
	});

	if (!transaction) {
		throw new HTTPException(404, { message: "Transaction not found" });
	}

	const refundedByTransactionId = await sumRefundsByTransaction(orgId, [
		transaction.id,
	]);

	const { stripeRefundId, amount: refundedAmount } = await executeAdminRefund({
		organization: org,
		transaction,
		adminUserId: user!.id,
		amount,
		refundedAmount:
			refundedByTransactionId.get(transaction.id) ?? new Decimal(0),
		reason,
		comment,
	});

	return c.json({
		message: `Refund of $${refundedAmount} created. Credits, Reset Passes and plan status update once Stripe confirms.`,
		stripeRefundId,
		amount: refundedAmount,
	});
});

admin.openapi(cancelDevpassSubscriptionRoute, async (c) => {
	const user = c.get("user");
	const { orgId } = c.req.valid("param");
	const { immediate, comment } = c.req.valid("json");

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId }, kind: { eq: "devpass" } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Subscriber not found" });
	}

	const subscriptionId = org.devPlanStripeSubscriptionId;
	if (!subscriptionId) {
		throw new HTTPException(400, {
			message: "This subscriber has no active DevPass subscription",
		});
	}

	const cancellationDetails = comment ? { comment } : undefined;

	try {
		if (immediate) {
			await getStripe().subscriptions.cancel(subscriptionId, {
				invoice_now: false,
				prorate: false,
				...(cancellationDetails
					? { cancellation_details: cancellationDetails }
					: {}),
			});
		} else {
			await getStripe().subscriptions.update(subscriptionId, {
				cancel_at_period_end: true,
				...(cancellationDetails
					? { cancellation_details: cancellationDetails }
					: {}),
			});
		}
	} catch (error) {
		// A subscription Stripe has already ended is exactly the state we want;
		// the plan columns are reset by the webhook (or the customer's next
		// dashboard visit), so report success instead of failing the action.
		if (isTerminalSubscriptionError(error)) {
			logger.info(
				`DevPass subscription ${subscriptionId} already terminal, skipping admin cancel`,
			);
		} else {
			throw error;
		}
	}

	await logAuditEvent({
		organizationId: orgId,
		userId: user!.id,
		action: "dev_plan.admin_cancel",
		resourceType: "dev_plan",
		resourceId: subscriptionId,
		metadata: {
			tier: org.devPlan,
			immediate,
			comment,
		},
	});

	return c.json({
		message: immediate
			? "DevPass subscription cancelled immediately"
			: "DevPass subscription will end at the end of the current period",
		immediate,
		subscriptionId,
	});
});

// =============================================================================
// Chat Plans admin routes
// =============================================================================

const chatPlansTierSchema = z.enum(["starter", "plus", "pro", "none"]);
const chatPlansStatusSchema = z.enum([
	"active",
	"cancelled_pending",
	"expired",
	"churned",
]);

const chatPlansSubscriberSchema = z.object({
	id: z.string(),
	name: z.string(),
	billingEmail: z.string(),
	ownerUserId: z.string().nullable(),
	ownerName: z.string().nullable(),
	ownerEmail: z.string().nullable(),
	tier: chatPlansTierSchema,
	status: chatPlansStatusSchema,
	hasPaymentIssue: z.boolean(),
	creditsUsed: z.string(),
	creditsLimit: z.string(),
	utilizationPct: z.number().nullable(),
	cycleStart: z.string().nullable(),
	cycleDaysIn: z.number().nullable(),
	expiresAt: z.string().nullable(),
	cancelled: z.boolean(),
	mrr: z.number(),
	realCost: z.number(),
	margin: z.number(),
	marginPct: z.number().nullable(),
	allTimeRevenue: z.number(),
	allTimeCost: z.number(),
	allTimeMargin: z.number(),
	subscribedSince: z.string().nullable(),
	tierChanges: z.number(),
	lastPaymentFailureAt: z.string().nullable(),
	createdAt: z.string(),
});

const chatPlansKpisSchema = z.object({
	activeByTier: z.object({
		starter: z.number(),
		plus: z.number(),
		pro: z.number(),
	}),
	totalActive: z.number(),
	cancelledPending: z.number(),
	churned: z.number(),
	grossMrr: z.number(),
	committedMrr: z.number(),
	startsThisMonth: z.number(),
	endsThisMonth: z.number(),
	netNewThisMonth: z.number(),
	refundsThisMonth: z.number(),
	refundedAmountThisMonth: z.number(),
	weightedAvgUtilization: z.number(),
	totalRealCostCycle: z.number(),
	totalMrrCycle: z.number(),
	totalMargin: z.number(),
	marginPct: z.number().nullable(),
});

const chatPlansListSchema = z.object({
	subscribers: z.array(chatPlansSubscriberSchema),
	total: z.number(),
	kpis: chatPlansKpisSchema,
	limit: z.number(),
	offset: z.number(),
});

const chatPlansSortBySchema = z.enum([
	"name",
	"billingEmail",
	"tier",
	"createdAt",
	"cycleStart",
	"expiresAt",
	"subscribedSince",
	"utilizationPct",
	"realCost",
	"margin",
	"mrr",
	"creditsUsed",
	"allTimeRevenue",
	"allTimeCost",
	"allTimeMargin",
]);

const chatPlansUtilizationSchema = z.enum(["low", "healthy", "high", "over"]);

const getChatPlansSubscribers = createRoute({
	method: "get",
	path: "/chat-plans",
	request: {
		query: z.object({
			limit: z.coerce.number().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
			search: z.string().optional(),
			tier: chatPlansTierSchema.optional(),
			status: chatPlansStatusSchema.optional(),
			utilization: chatPlansUtilizationSchema.optional(),
			marginNegative: booleanQueryParam.optional(),
			showChurned: booleanQueryParam.optional(),
			sortBy: chatPlansSortBySchema.default("subscribedSince").optional(),
			sortOrder: sortOrderSchema.default("desc").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: chatPlansListSchema.openapi({}),
				},
			},
			description: "List of Chat Plan subscribers.",
		},
	},
});

const chatPlansTransactionSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	type: z.string(),
	amount: z.string().nullable(),
	creditAmount: z.string().nullable(),
	currency: z.string(),
	status: z.string(),
	description: z.string().nullable(),
});

const chatPlansPaymentFailureSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	amount: z.string().nullable(),
	currency: z.string(),
	declineCode: z.string().nullable(),
	failureMessage: z.string().nullable(),
	source: z.string().nullable(),
});

const chatPlansDetailSchema = z.object({
	subscriber: chatPlansSubscriberSchema,
	transactions: z.array(chatPlansTransactionSchema),
	paymentFailures: z.array(chatPlansPaymentFailureSchema),
});

const getChatPlansSubscriber = createRoute({
	method: "get",
	path: "/chat-plans/{orgId}",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: chatPlansDetailSchema.openapi({}),
				},
			},
			description: "Chat Plan subscriber detail.",
		},
		404: {
			description: "Subscriber not found.",
		},
	},
});

const chatPlansTimeseriesPointSchema = z.object({
	date: z.string(),
	revenue: z.number(),
	cost: z.number(),
	margin: z.number(),
});

const chatPlansTimeseriesSchema = z.object({
	data: z.array(chatPlansTimeseriesPointSchema),
	totals: z.object({
		revenue: z.number(),
		cost: z.number(),
		margin: z.number(),
	}),
	range: z.object({
		from: z.string(),
		to: z.string(),
	}),
});

const getChatPlansTimeseries = createRoute({
	method: "get",
	path: "/chat-plans/timeseries",
	request: {
		query: z.object({
			from: isoDateQuerySchema.optional(),
			to: isoDateQuerySchema.optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: chatPlansTimeseriesSchema.openapi({}),
				},
			},
			description: "Chat Plan revenue/cost/margin per day.",
		},
	},
});

const chatPlansUsageRowSchema = z.object({
	id: z.string(),
	requestCount: z.number(),
	totalTokens: z.number(),
	cost: z.number(),
});

const chatPlansUsageSchema = z.object({
	models: z.array(chatPlansUsageRowSchema),
	providers: z.array(chatPlansUsageRowSchema),
	sources: z.array(chatPlansUsageRowSchema),
	range: z.object({
		from: z.string(),
		to: z.string(),
	}),
});

const getChatPlansUsage = createRoute({
	method: "get",
	path: "/chat-plans/usage",
	request: {
		query: z.object({
			from: isoDateQuerySchema.optional(),
			to: isoDateQuerySchema.optional(),
			limit: z.coerce.number().int().min(1).max(50).default(10).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: chatPlansUsageSchema.openapi({}),
				},
			},
			description: "Chat Plan usage breakdown by model, provider, and source.",
		},
	},
});

function chatTierPriceOf(tier: string): number {
	if (tier === "starter" || tier === "plus" || tier === "pro") {
		return CHAT_PLAN_PRICES[tier];
	}
	return 0;
}

function deriveChatStatus(
	tier: string,
	cancelled: boolean,
	expiresAt: Date | null,
	now: Date,
): "active" | "cancelled_pending" | "expired" | "churned" {
	if (tier === "none") {
		return "churned";
	}
	if (expiresAt && expiresAt.getTime() <= now.getTime()) {
		return "expired";
	}
	if (cancelled) {
		return "cancelled_pending";
	}
	return "active";
}

admin.openapi(getChatPlansSubscribers, async (c) => {
	const query = c.req.valid("query");
	const limit = query.limit ?? 50;
	const offset = query.offset ?? 0;
	const search = query.search;
	const tierFilter = query.tier;
	const statusFilter = query.status;
	const utilizationFilter = query.utilization;
	const marginNegative = query.marginNegative ?? false;
	const showChurned = query.showChurned ?? false;
	const includeChurned = showChurned || statusFilter === "churned";
	const sortBy = query.sortBy ?? "subscribedSince";
	const sortOrder = query.sortOrder ?? "desc";

	const now = new Date();
	const monthStart = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);

	// Subquery: real provider cost in current cycle, per org. Credits-mode cost
	// only: BYOK ("api-keys") usage is paid by the customer's own provider key,
	// so it is not a cost we bear and must not depress the margin.
	const realCostSub = db
		.select({
			organizationId: tables.project.organizationId,
			realCost:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
					"real_cost",
				),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.project.organizationId, tables.organization.id),
				isNotNull(tables.organization.chatPlanBillingCycleStart),
				sql`${projectHourlyStats.hourTimestamp} >= ${tables.organization.chatPlanBillingCycleStart}`,
			),
		)
		.groupBy(tables.project.organizationId)
		.as("real_cost_sub");

	const subscribedSinceSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			firstStart: sql<string>`MIN(${tables.transaction.createdAt})`.as(
				"first_start",
			),
		})
		.from(tables.transaction)
		.where(eq(tables.transaction.type, "chat_plan_start"))
		.groupBy(tables.transaction.organizationId)
		.as("subscribed_since_sub");

	const tierChangesSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			count: sql<number>`COUNT(*)`.as("tier_change_count"),
		})
		.from(tables.transaction)
		.where(
			inArray(tables.transaction.type, [
				"chat_plan_upgrade",
				"chat_plan_downgrade",
			]),
		)
		.groupBy(tables.transaction.organizationId)
		.as("tier_changes_sub");

	const lastPaymentFailureSub = db
		.select({
			organizationId: tables.paymentFailure.organizationId,
			lastFailureAt: sql<string>`MAX(${tables.paymentFailure.createdAt})`.as(
				"last_failure_at",
			),
		})
		.from(tables.paymentFailure)
		.groupBy(tables.paymentFailure.organizationId)
		.as("last_payment_failure_sub");

	const ownerSub = buildOrganizationOwnerSubquery();

	// All-time provider cost per org: every project, every cycle, no status or
	// billing-cycle window. Scoped to chat orgs so the aggregation doesn't scan
	// every org's hourly stats.
	const allTimeCostSub = db
		.select({
			organizationId: tables.project.organizationId,
			// Credits-mode cost only — BYOK usage is not a cost we bear.
			cost: sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
				"all_time_cost",
			),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.project.organizationId, tables.organization.id),
				eq(tables.organization.kind, "chat"),
			),
		)
		.groupBy(tables.project.organizationId)
		.as("all_time_cost_sub");

	// All-time Chat Plan revenue per org: sum of completed chat plan payments
	// (`amount` = actual dollars paid). Deduplicated by invoice with the same
	// NOT EXISTS guard as the timeseries endpoint — the first invoice of a
	// subscription inserts BOTH a `chat_plan_start` and a `chat_plan_renewal`
	// row, which would otherwise double-count.
	const allTimeRevenueSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			revenue:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"all_time_revenue",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.transaction.organizationId, tables.organization.id),
				eq(tables.organization.kind, "chat"),
			),
		)
		.where(
			and(
				eq(tables.transaction.status, "completed"),
				inArray(tables.transaction.type, [...CHAT_PLAN_TX_TYPES]),
				firstRowPerInvoiceFilter(CHAT_PLAN_TX_TYPES),
			),
		)
		.groupBy(tables.transaction.organizationId)
		.as("all_time_revenue_sub");

	// Refunds against Chat Plan payments per org, netted out of revenue.
	const allTimeRefundOriginalTx = aliasedTable(
		tables.transaction,
		"chat_all_time_refund_original_tx",
	);
	const allTimeRefundSub = db
		.select({
			organizationId: tables.transaction.organizationId,
			refund:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"all_time_refund",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			allTimeRefundOriginalTx,
			eq(tables.transaction.relatedTransactionId, allTimeRefundOriginalTx.id),
		)
		.innerJoin(
			tables.organization,
			and(
				eq(tables.transaction.organizationId, tables.organization.id),
				eq(tables.organization.kind, "chat"),
			),
		)
		.where(
			and(
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				inArray(allTimeRefundOriginalTx.type, [...CHAT_PLAN_TX_TYPES]),
			),
		)
		.groupBy(tables.transaction.organizationId)
		.as("chat_all_time_refund_sub");

	const tierPriceExpr = sql<number>`CASE
		WHEN ${tables.organization.chatPlan} = 'starter' THEN ${CHAT_PLAN_PRICES.starter}
		WHEN ${tables.organization.chatPlan} = 'plus' THEN ${CHAT_PLAN_PRICES.plus}
		WHEN ${tables.organization.chatPlan} = 'pro' THEN ${CHAT_PLAN_PRICES.pro}
		ELSE 0
	END`;

	const utilizationExpr = sql<number | null>`CASE
		WHEN CAST(${tables.organization.chatPlanCreditsLimit} AS NUMERIC) > 0
		THEN (CAST(${tables.organization.chatPlanCreditsUsed} AS NUMERIC)
			/ CAST(${tables.organization.chatPlanCreditsLimit} AS NUMERIC)) * 100
		ELSE NULL
	END`;

	const realCostExpr = sql<number>`COALESCE(CAST(${realCostSub.realCost} AS NUMERIC), 0)`;
	const marginExpr = sql<number>`(${tierPriceExpr}) - COALESCE(CAST(${realCostSub.realCost} AS NUMERIC), 0)`;

	const allTimeCostExpr = sql<number>`COALESCE(CAST(${allTimeCostSub.cost} AS NUMERIC), 0)`;
	const allTimeRevenueExpr = sql<number>`(COALESCE(CAST(${allTimeRevenueSub.revenue} AS NUMERIC), 0) - COALESCE(CAST(${allTimeRefundSub.refund} AS NUMERIC), 0))`;
	const allTimeMarginExpr = sql<number>`(${allTimeRevenueExpr}) - (${allTimeCostExpr})`;

	const conditions = [];

	// Chat Plan scope: subscribers (chatPlan != 'none') OR (showChurned && has
	// past chat_plan_start). Chat plans live on the dedicated Chat org, so
	// restrict to kind='chat'.
	conditions.push(eq(tables.organization.kind, "chat"));
	if (includeChurned) {
		conditions.push(
			or(
				ne(tables.organization.chatPlan, "none"),
				isNotNull(subscribedSinceSub.firstStart),
			)!,
		);
	} else {
		conditions.push(ne(tables.organization.chatPlan, "none"));
	}

	if (tierFilter) {
		conditions.push(eq(tables.organization.chatPlan, tierFilter));
	}

	if (statusFilter === "active") {
		conditions.push(ne(tables.organization.chatPlan, "none"));
		conditions.push(eq(tables.organization.chatPlanCancelled, false));
		conditions.push(
			or(
				isNull(tables.organization.chatPlanExpiresAt),
				sql`${tables.organization.chatPlanExpiresAt} > NOW()`,
			)!,
		);
	} else if (statusFilter === "cancelled_pending") {
		conditions.push(ne(tables.organization.chatPlan, "none"));
		conditions.push(eq(tables.organization.chatPlanCancelled, true));
		conditions.push(
			or(
				isNull(tables.organization.chatPlanExpiresAt),
				sql`${tables.organization.chatPlanExpiresAt} > NOW()`,
			)!,
		);
	} else if (statusFilter === "expired") {
		conditions.push(ne(tables.organization.chatPlan, "none"));
		conditions.push(isNotNull(tables.organization.chatPlanExpiresAt));
		conditions.push(sql`${tables.organization.chatPlanExpiresAt} <= NOW()`);
	} else if (statusFilter === "churned") {
		conditions.push(eq(tables.organization.chatPlan, "none"));
		conditions.push(isNotNull(subscribedSinceSub.firstStart));
	}

	if (utilizationFilter === "low") {
		conditions.push(sql`${utilizationExpr} < 20`);
	} else if (utilizationFilter === "healthy") {
		conditions.push(sql`${utilizationExpr} >= 20 AND ${utilizationExpr} <= 80`);
	} else if (utilizationFilter === "high") {
		conditions.push(sql`${utilizationExpr} > 80 AND ${utilizationExpr} <= 100`);
	} else if (utilizationFilter === "over") {
		conditions.push(sql`${utilizationExpr} > 100`);
	}

	if (marginNegative) {
		conditions.push(sql`${marginExpr} < 0`);
	}

	if (search) {
		const searchLower = search.toLowerCase();
		conditions.push(
			or(
				sql`LOWER(${tables.organization.name}) LIKE ${`%${searchLower}%`}`,
				sql`LOWER(${tables.organization.billingEmail}) LIKE ${`%${searchLower}%`}`,
				sql`${tables.organization.id} LIKE ${`%${search}%`}`,
				sql`LOWER(${ownerSub.userEmail}) LIKE ${`%${searchLower}%`}`,
			)!,
		);
	}

	const whereClause = and(...conditions);

	const orderFn = sortOrder === "asc" ? asc : desc;
	const sortColumnMap = {
		name: tables.organization.name,
		billingEmail: tables.organization.billingEmail,
		tier: tables.organization.chatPlan,
		createdAt: tables.organization.createdAt,
		cycleStart: tables.organization.chatPlanBillingCycleStart,
		expiresAt: tables.organization.chatPlanExpiresAt,
		subscribedSince: sql`${subscribedSinceSub.firstStart}`,
		utilizationPct: sql`${utilizationExpr}`,
		realCost: sql`${realCostExpr}`,
		margin: sql`${marginExpr}`,
		mrr: sql`${tierPriceExpr}`,
		creditsUsed: sql`CAST(${tables.organization.chatPlanCreditsUsed} AS NUMERIC)`,
		allTimeRevenue: sql`${allTimeRevenueExpr}`,
		allTimeCost: sql`${allTimeCostExpr}`,
		allTimeMargin: sql`${allTimeMarginExpr}`,
	} as const;
	const sortColumn = sortColumnMap[sortBy];

	const baseSelect = db
		.select({
			id: tables.organization.id,
			name: tables.organization.name,
			billingEmail: tables.organization.billingEmail,
			tier: tables.organization.chatPlan,
			creditsUsed: tables.organization.chatPlanCreditsUsed,
			creditsLimit: tables.organization.chatPlanCreditsLimit,
			cycleStart: tables.organization.chatPlanBillingCycleStart,
			expiresAt: tables.organization.chatPlanExpiresAt,
			cancelled: tables.organization.chatPlanCancelled,
			paymentStatus: tables.organization.subscriptionPaymentStatus,
			createdAt: tables.organization.createdAt,
			utilizationPct: utilizationExpr,
			mrr: tierPriceExpr,
			realCost: realCostExpr,
			margin: marginExpr,
			allTimeRevenue: allTimeRevenueExpr,
			allTimeCost: allTimeCostExpr,
			allTimeMargin: allTimeMarginExpr,
			subscribedSince: subscribedSinceSub.firstStart,
			tierChanges: sql<number>`COALESCE(${tierChangesSub.count}, 0)`,
			lastPaymentFailureAt: lastPaymentFailureSub.lastFailureAt,
			ownerUserId: ownerSub.userId,
			ownerName: ownerSub.userName,
			ownerEmail: ownerSub.userEmail,
		})
		.from(tables.organization)
		.leftJoin(
			realCostSub,
			eq(tables.organization.id, realCostSub.organizationId),
		)
		.leftJoin(
			subscribedSinceSub,
			eq(tables.organization.id, subscribedSinceSub.organizationId),
		)
		.leftJoin(
			tierChangesSub,
			eq(tables.organization.id, tierChangesSub.organizationId),
		)
		.leftJoin(
			lastPaymentFailureSub,
			eq(tables.organization.id, lastPaymentFailureSub.organizationId),
		)
		.leftJoin(ownerSub, eq(tables.organization.id, ownerSub.organizationId))
		.leftJoin(
			allTimeCostSub,
			eq(tables.organization.id, allTimeCostSub.organizationId),
		)
		.leftJoin(
			allTimeRevenueSub,
			eq(tables.organization.id, allTimeRevenueSub.organizationId),
		)
		.leftJoin(
			allTimeRefundSub,
			eq(tables.organization.id, allTimeRefundSub.organizationId),
		);

	const rowsQuery = baseSelect
		.where(whereClause)
		.orderBy(orderFn(sortColumn), asc(tables.organization.id))
		.limit(limit)
		.offset(offset);

	const countSelect = db
		.select({ count: sql<number>`COUNT(*)` })
		.from(tables.organization)
		.leftJoin(
			realCostSub,
			eq(tables.organization.id, realCostSub.organizationId),
		)
		.leftJoin(
			subscribedSinceSub,
			eq(tables.organization.id, subscribedSinceSub.organizationId),
		)
		.leftJoin(
			tierChangesSub,
			eq(tables.organization.id, tierChangesSub.organizationId),
		)
		.leftJoin(
			lastPaymentFailureSub,
			eq(tables.organization.id, lastPaymentFailureSub.organizationId),
		)
		.leftJoin(ownerSub, eq(tables.organization.id, ownerSub.organizationId));

	const countQuery = countSelect.where(whereClause);

	const activeRowsQuery = db
		.select({
			tier: tables.organization.chatPlan,
			cancelled: tables.organization.chatPlanCancelled,
			count: sql<number>`COUNT(*)`,
		})
		.from(tables.organization)
		.where(
			and(
				eq(tables.organization.kind, "chat"),
				ne(tables.organization.chatPlan, "none"),
				or(
					isNull(tables.organization.chatPlanExpiresAt),
					sql`${tables.organization.chatPlanExpiresAt} > NOW()`,
				)!,
			),
		)
		.groupBy(
			tables.organization.chatPlan,
			tables.organization.chatPlanCancelled,
		);

	const churnedQuery = db
		.select({
			count: sql<number>`COUNT(DISTINCT ${tables.transaction.organizationId})`,
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.transaction.type, "chat_plan_start"),
				eq(tables.organization.kind, "chat"),
				eq(tables.organization.chatPlan, "none"),
			),
		);

	const startsQuery = db
		.select({ count: sql<number>`COUNT(*)` })
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.type, "chat_plan_start"),
				gte(tables.transaction.createdAt, monthStart),
			),
		);

	const endsQuery = db
		.select({ count: sql<number>`COUNT(*)` })
		.from(tables.transaction)
		.where(
			and(
				inArray(tables.transaction.type, ["chat_plan_cancel", "chat_plan_end"]),
				gte(tables.transaction.createdAt, monthStart),
			),
		);

	const refundOriginalTx = aliasedTable(
		tables.transaction,
		"chat_refund_original_tx",
	);
	const refundsQuery = db
		.select({
			count: sql<number>`COUNT(*)`,
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.innerJoin(
			refundOriginalTx,
			eq(tables.transaction.relatedTransactionId, refundOriginalTx.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				gte(tables.transaction.createdAt, monthStart),
				eq(tables.organization.kind, "chat"),
				inArray(refundOriginalTx.type, [...CHAT_PLAN_TX_TYPES]),
			),
		);

	const utilQuery = db
		.select({
			totalUsed: sql<string>`COALESCE(SUM(CAST(${tables.organization.chatPlanCreditsUsed} AS NUMERIC)), 0)`,
			totalLimit: sql<string>`COALESCE(SUM(CAST(${tables.organization.chatPlanCreditsLimit} AS NUMERIC)), 0)`,
		})
		.from(tables.organization)
		.where(
			and(
				eq(tables.organization.kind, "chat"),
				ne(tables.organization.chatPlan, "none"),
				or(
					isNull(tables.organization.chatPlanExpiresAt),
					sql`${tables.organization.chatPlanExpiresAt} > NOW()`,
				)!,
			),
		);

	const universeQuery = db
		.select({
			totalCost: sql<string>`COALESCE(SUM(CAST(${realCostSub.realCost} AS NUMERIC)), 0)`,
			totalMrr: sql<string>`COALESCE(SUM(${tierPriceExpr}), 0)`,
		})
		.from(tables.organization)
		.leftJoin(
			realCostSub,
			eq(tables.organization.id, realCostSub.organizationId),
		)
		.where(
			and(
				eq(tables.organization.kind, "chat"),
				ne(tables.organization.chatPlan, "none"),
				or(
					isNull(tables.organization.chatPlanExpiresAt),
					sql`${tables.organization.chatPlanExpiresAt} > NOW()`,
				)!,
			),
		);

	const [
		rows,
		[countRow],
		activeRows,
		[churnedRow],
		[startsRow],
		[endsRow],
		[refundsRow],
		[utilRow],
		[universeRow],
	] = await Promise.all([
		rowsQuery,
		countQuery,
		activeRowsQuery,
		churnedQuery,
		startsQuery,
		endsQuery,
		refundsQuery,
		utilQuery,
		universeQuery,
	]);
	const total = Number(countRow?.count ?? 0);

	const activeByTier = { starter: 0, plus: 0, pro: 0 };
	const cancellingByTier = { starter: 0, plus: 0, pro: 0 };
	for (const r of activeRows) {
		const tierKey = r.tier as keyof typeof activeByTier;
		if (tierKey in activeByTier) {
			const n = Number(r.count);
			activeByTier[tierKey] += n;
			if (r.cancelled) {
				cancellingByTier[tierKey] += n;
			}
		}
	}
	const totalActive =
		activeByTier.starter + activeByTier.plus + activeByTier.pro;
	const starterMrr = activeByTier.starter * CHAT_PLAN_PRICES.starter;
	const plusMrr = activeByTier.plus * CHAT_PLAN_PRICES.plus;
	const proMrr = activeByTier.pro * CHAT_PLAN_PRICES.pro;
	const grossMrr = starterMrr + plusMrr + proMrr;
	const cancellingStarterMrr =
		cancellingByTier.starter * CHAT_PLAN_PRICES.starter;
	const cancellingPlusMrr = cancellingByTier.plus * CHAT_PLAN_PRICES.plus;
	const cancellingProMrr = cancellingByTier.pro * CHAT_PLAN_PRICES.pro;
	const cancellingMrr =
		cancellingStarterMrr + cancellingPlusMrr + cancellingProMrr;
	const committedMrr = grossMrr - cancellingMrr;
	const cancelledPending =
		cancellingByTier.starter + cancellingByTier.plus + cancellingByTier.pro;

	const churned = Number(churnedRow?.count ?? 0);
	const startsThisMonth = Number(startsRow?.count ?? 0);
	const endsThisMonth = Number(endsRow?.count ?? 0);
	const refundsThisMonth = Number(refundsRow?.count ?? 0);
	const refundedAmountThisMonth = Number(refundsRow?.total ?? 0);

	const totalUsed = Number(utilRow?.totalUsed ?? 0);
	const totalLimit = Number(utilRow?.totalLimit ?? 0);
	const weightedAvgUtilization =
		totalLimit > 0 ? (totalUsed / totalLimit) * 100 : 0;

	const totalRealCostCycle = Number(universeRow?.totalCost ?? 0);
	const totalMrrCycle = Number(universeRow?.totalMrr ?? 0);
	const totalMargin = totalMrrCycle - totalRealCostCycle;

	const subscribers = rows.map((row) => {
		const tier = row.tier;
		const cancelled = row.cancelled;
		const expiresAt = row.expiresAt;
		const status = deriveChatStatus(tier, cancelled, expiresAt, now);

		const cycleStart = row.cycleStart;
		const cycleDaysIn = cycleStart
			? Math.max(
					0,
					Math.floor(
						(now.getTime() - cycleStart.getTime()) / (1000 * 60 * 60 * 24),
					),
				)
			: null;

		const utilizationPctRaw = row.utilizationPct;
		const utilizationPct =
			utilizationPctRaw === null || utilizationPctRaw === undefined
				? null
				: Number(utilizationPctRaw);

		const lastPaymentFailureAt = row.lastPaymentFailureAt
			? new Date(row.lastPaymentFailureAt).toISOString()
			: null;
		const hasPaymentIssue = row.paymentStatus === "past_due";

		const mrrNum = Number(row.mrr ?? 0);
		const marginNum = Number(row.margin ?? 0);
		const marginPct = mrrNum > 0 ? (marginNum / mrrNum) * 100 : null;

		return {
			id: row.id,
			name: row.name,
			billingEmail: row.billingEmail,
			ownerUserId: row.ownerUserId ?? null,
			ownerName: row.ownerName ?? null,
			ownerEmail: row.ownerEmail ?? null,
			tier,
			status,
			hasPaymentIssue,
			creditsUsed: String(row.creditsUsed),
			creditsLimit: String(row.creditsLimit),
			utilizationPct,
			cycleStart: cycleStart ? cycleStart.toISOString() : null,
			cycleDaysIn,
			expiresAt: expiresAt ? expiresAt.toISOString() : null,
			cancelled,
			mrr: mrrNum,
			realCost: Number(row.realCost ?? 0),
			margin: marginNum,
			marginPct,
			allTimeRevenue: Number(row.allTimeRevenue ?? 0),
			allTimeCost: Number(row.allTimeCost ?? 0),
			allTimeMargin: Number(row.allTimeMargin ?? 0),
			subscribedSince: row.subscribedSince
				? new Date(row.subscribedSince).toISOString()
				: null,
			tierChanges: Number(row.tierChanges ?? 0),
			lastPaymentFailureAt,
			createdAt: row.createdAt.toISOString(),
		};
	});

	const kpiMarginPct =
		totalMrrCycle > 0 ? (totalMargin / totalMrrCycle) * 100 : null;

	return c.json({
		subscribers,
		total,
		kpis: {
			activeByTier,
			totalActive,
			cancelledPending,
			churned,
			grossMrr,
			committedMrr,
			startsThisMonth,
			endsThisMonth,
			netNewThisMonth: startsThisMonth - endsThisMonth,
			refundsThisMonth,
			refundedAmountThisMonth,
			weightedAvgUtilization,
			totalRealCostCycle,
			totalMrrCycle,
			totalMargin,
			marginPct: kpiMarginPct,
		},
		limit,
		offset,
	});
});

// Registered before the `/chat-plans/{orgId}` handler below: Hono matches
// routes in registration order, so the literal `/chat-plans/timeseries` path
// must be declared first or it would be captured as `orgId="timeseries"`.
admin.openapi(getChatPlansTimeseries, async (c) => {
	const query = c.req.valid("query");
	const now = new Date();

	let startDate: Date;
	let endDate: Date;
	if (query.from && query.to) {
		({ startDate, endDate } = parseIsoDayRange(query.from, query.to));
		assertDailySeriesSpan(startDate, endDate);
	} else {
		const [oldest] = await db
			.select({
				minDate: sql<string>`MIN(${tables.transaction.createdAt})`.as(
					"min_date",
				),
			})
			.from(tables.transaction)
			.innerJoin(
				tables.organization,
				eq(tables.transaction.organizationId, tables.organization.id),
			)
			.where(
				and(
					eq(tables.transaction.type, "chat_plan_start"),
					eq(tables.organization.kind, "chat"),
				),
			);
		startDate = oldest?.minDate ? new Date(oldest.minDate) : now;
		startDate.setUTCHours(0, 0, 0, 0);
		endDate = new Date(now);
		endDate.setUTCHours(23, 59, 59, 999);
	}

	if (endDate.getTime() < startDate.getTime()) {
		endDate = new Date(startDate);
		endDate.setUTCHours(23, 59, 59, 999);
	}

	// Revenue per day from completed Chat Plan transactions, scoped to chat orgs.
	// Sums `amount` (actual dollars paid). Deduplicated by (stripe_invoice_id,
	// organization_id): the first invoice of every subscription triggers both a
	// `chat_plan_start` and a `chat_plan_renewal` row for the same invoice.
	const revenuePerDayQuery = db
		.select({
			date: sql<string>`DATE(${tables.transaction.createdAt})`.as("date"),
			total:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.transaction.status, "completed"),
				eq(tables.organization.kind, "chat"),
				gte(tables.transaction.createdAt, startDate),
				lte(tables.transaction.createdAt, endDate),
				inArray(tables.transaction.type, [...CHAT_PLAN_TX_TYPES]),
				firstRowPerInvoiceFilter(CHAT_PLAN_TX_TYPES),
			),
		)
		.groupBy(sql`DATE(${tables.transaction.createdAt})`)
		.orderBy(asc(sql`DATE(${tables.transaction.createdAt})`));

	// Refunds per day for Chat Plan transactions, netted out of revenue.
	const originalTx = aliasedTable(tables.transaction, "chat_original_tx");
	const refundsPerDayQuery = db
		.select({
			date: sql<string>`DATE(${tables.transaction.createdAt})`.as("date"),
			total:
				sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(tables.transaction)
		.innerJoin(
			originalTx,
			eq(tables.transaction.relatedTransactionId, originalTx.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.transaction.organizationId, tables.organization.id),
		)
		.where(
			and(
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				eq(tables.organization.kind, "chat"),
				gte(tables.transaction.createdAt, startDate),
				lte(tables.transaction.createdAt, endDate),
				inArray(originalTx.type, [...CHAT_PLAN_TX_TYPES]),
			),
		)
		.groupBy(sql`DATE(${tables.transaction.createdAt})`)
		.orderBy(asc(sql`DATE(${tables.transaction.createdAt})`));

	// Provider cost per day for projects belonging to orgs that are or were ever
	// on a Chat Plan (currently chatPlan != 'none' OR have a historical
	// chat_plan_start), scoped to chat orgs.
	const costPerDayQuery = db
		.select({
			date: sql<string>`DATE(${projectHourlyStats.hourTimestamp})`.as("date"),
			// Credits-mode cost only — BYOK usage is not a cost we bear.
			total:
				sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`.as(
					"total",
				),
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.organization.kind, "chat"),
				gte(projectHourlyStats.hourTimestamp, startDate),
				lte(projectHourlyStats.hourTimestamp, endDate),
				or(
					ne(tables.organization.chatPlan, "none"),
					sql`EXISTS (
						SELECT 1 FROM ${tables.transaction} t
						WHERE t.organization_id = ${tables.organization.id}
						AND t.type = 'chat_plan_start'
					)`,
				)!,
			),
		)
		.groupBy(sql`DATE(${projectHourlyStats.hourTimestamp})`)
		.orderBy(asc(sql`DATE(${projectHourlyStats.hourTimestamp})`));

	const [revenuePerDay, refundsPerDay, costPerDay] = await Promise.all([
		revenuePerDayQuery,
		refundsPerDayQuery,
		costPerDayQuery,
	]);

	const revenueMap = new Map<string, number>();
	for (const row of revenuePerDay) {
		revenueMap.set(row.date, Number(row.total));
	}
	const refundMap = new Map<string, number>();
	for (const row of refundsPerDay) {
		refundMap.set(row.date, Number(row.total));
	}
	const costMap = new Map<string, number>();
	for (const row of costPerDay) {
		costMap.set(row.date, Number(row.total));
	}

	const data: Array<{
		date: string;
		revenue: number;
		cost: number;
		margin: number;
	}> = [];

	const cursor = new Date(
		Date.UTC(
			startDate.getUTCFullYear(),
			startDate.getUTCMonth(),
			startDate.getUTCDate(),
		),
	);
	const lastDay = Date.UTC(
		endDate.getUTCFullYear(),
		endDate.getUTCMonth(),
		endDate.getUTCDate(),
	);

	let totalRevenue = 0;
	let totalCost = 0;

	while (cursor.getTime() <= lastDay) {
		const iso = cursor.toISOString().slice(0, 10);
		const revenue = (revenueMap.get(iso) ?? 0) - (refundMap.get(iso) ?? 0);
		const cost = costMap.get(iso) ?? 0;
		const margin = revenue - cost;
		data.push({ date: iso, revenue, cost, margin });
		totalRevenue += revenue;
		totalCost += cost;
		cursor.setUTCDate(cursor.getUTCDate() + 1);
	}

	return c.json({
		data,
		totals: {
			revenue: totalRevenue,
			cost: totalCost,
			margin: totalRevenue - totalCost,
		},
		range: {
			from: startDate.toISOString().slice(0, 10),
			to: endDate.toISOString().slice(0, 10),
		},
	});
});

admin.openapi(getChatPlansUsage, async (c) => {
	const query = c.req.valid("query");
	const limit = query.limit ?? 10;
	const now = new Date();

	let startDate: Date;
	let endDate: Date;
	if (query.from && query.to) {
		({ startDate, endDate } = parseIsoDayRange(query.from, query.to));
	} else {
		startDate = new Date(now);
		startDate.setUTCDate(startDate.getUTCDate() - 30);
		startDate.setUTCHours(0, 0, 0, 0);
		endDate = new Date(now);
		endDate.setUTCHours(23, 59, 59, 999);
	}

	if (endDate.getTime() < startDate.getTime()) {
		endDate = new Date(startDate);
		endDate.setUTCHours(23, 59, 59, 999);
	}

	// Filter: only chat orgs that are or were ever on a Chat Plan. Mirrors the
	// cost-per-day query in /chat-plans/timeseries.
	const chatPlanOrgFilter = and(
		eq(tables.organization.kind, "chat"),
		or(
			ne(tables.organization.chatPlan, "none"),
			sql`EXISTS (
				SELECT 1 FROM ${tables.transaction} t
				WHERE t.organization_id = ${tables.organization.id}
				AND t.type = 'chat_plan_start'
			)`,
		)!,
	);

	const projectModelWhere = and(
		gte(projectHourlyModelStats.hourTimestamp, startDate),
		lte(projectHourlyModelStats.hourTimestamp, endDate),
		chatPlanOrgFilter,
	);

	const modelRowsQuery = db
		.select({
			id: projectHourlyModelStats.usedModel,
			requestCount:
				sql<number>`COALESCE(SUM(${projectHourlyModelStats.requestCount}), 0)`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC)), 0)`.as(
					"total_tokens",
				),
			cost: sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`.as(
				"cost",
			),
		})
		.from(projectHourlyModelStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyModelStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(projectModelWhere)
		.groupBy(projectHourlyModelStats.usedModel)
		.orderBy(
			desc(
				sql`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`,
			),
		)
		.limit(limit);

	const providerRowsQuery = db
		.select({
			id: projectHourlyModelStats.usedProvider,
			requestCount:
				sql<number>`COALESCE(SUM(${projectHourlyModelStats.requestCount}), 0)`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`COALESCE(SUM(CAST(${projectHourlyModelStats.totalTokens} AS NUMERIC)), 0)`.as(
					"total_tokens",
				),
			cost: sql<number>`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`.as(
				"cost",
			),
		})
		.from(projectHourlyModelStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyModelStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(projectModelWhere)
		.groupBy(projectHourlyModelStats.usedProvider)
		.orderBy(
			desc(
				sql`COALESCE(SUM(cast(${projectHourlyModelStats.cost} as double precision)), 0)`,
			),
		)
		.limit(limit);

	const projectSourceWhere = and(
		gte(projectHourlySourceStats.hourTimestamp, startDate),
		lte(projectHourlySourceStats.hourTimestamp, endDate),
		chatPlanOrgFilter,
	);

	const sourceRowsQuery = db
		.select({
			id: projectHourlySourceStats.source,
			requestCount:
				sql<number>`COALESCE(SUM(${projectHourlySourceStats.requestCount}), 0)`.as(
					"request_count",
				),
			totalTokens:
				sql<number>`COALESCE(SUM(CAST(${projectHourlySourceStats.totalTokens} AS NUMERIC)), 0)`.as(
					"total_tokens",
				),
			cost: sql<number>`COALESCE(SUM(cast(${projectHourlySourceStats.cost} as double precision)), 0)`.as(
				"cost",
			),
		})
		.from(projectHourlySourceStats)
		.innerJoin(
			tables.project,
			eq(projectHourlySourceStats.projectId, tables.project.id),
		)
		.innerJoin(
			tables.organization,
			eq(tables.project.organizationId, tables.organization.id),
		)
		.where(projectSourceWhere)
		.groupBy(projectHourlySourceStats.source)
		.orderBy(
			desc(
				sql`COALESCE(SUM(cast(${projectHourlySourceStats.cost} as double precision)), 0)`,
			),
		)
		.limit(limit);

	const [modelRows, providerRows, sourceRows] = await Promise.all([
		modelRowsQuery,
		providerRowsQuery,
		sourceRowsQuery,
	]);

	const mapRow = (r: {
		id: string | null;
		requestCount: number;
		totalTokens: number;
		cost: number;
	}) => ({
		id: r.id ?? "unknown",
		requestCount: Number(r.requestCount),
		totalTokens: Number(r.totalTokens),
		cost: Number(r.cost),
	});

	return c.json({
		models: modelRows.map(mapRow),
		providers: providerRows.map(mapRow),
		sources: sourceRows.map(mapRow),
		range: {
			from: startDate.toISOString().slice(0, 10),
			to: endDate.toISOString().slice(0, 10),
		},
	});
});

admin.openapi(getChatPlansSubscriber, async (c) => {
	const { orgId } = c.req.valid("param");
	const now = new Date();

	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId }, kind: { eq: "chat" } },
	});

	if (!org) {
		throw new HTTPException(404, { message: "Subscriber not found" });
	}

	const ownerQuery = db
		.select({
			userId: tables.user.id,
			userName: tables.user.name,
			userEmail: tables.user.email,
		})
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.userOrganization.userId, tables.user.id))
		.where(
			and(
				eq(tables.userOrganization.organizationId, orgId),
				eq(tables.userOrganization.role, "owner"),
			),
		)
		.limit(1);

	const firstStartQuery = db
		.select({
			firstStart: sql<string>`MIN(${tables.transaction.createdAt})`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				eq(tables.transaction.type, "chat_plan_start"),
			),
		);

	const tierChangesQuery = db
		.select({
			count: sql<number>`COUNT(*)`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				inArray(tables.transaction.type, [
					"chat_plan_upgrade",
					"chat_plan_downgrade",
				]),
			),
		);

	const realCostQuery = org.chatPlanBillingCycleStart
		? db
				.select({
					total: sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`,
				})
				.from(projectHourlyStats)
				.innerJoin(
					tables.project,
					eq(projectHourlyStats.projectId, tables.project.id),
				)
				.where(
					and(
						eq(tables.project.organizationId, orgId),
						gte(
							projectHourlyStats.hourTimestamp,
							org.chatPlanBillingCycleStart,
						),
					),
				)
		: Promise.resolve([{ total: "0" }]);

	const allTimeCostQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${projectHourlyStats.creditsCost} AS NUMERIC)), 0)`,
		})
		.from(projectHourlyStats)
		.innerJoin(
			tables.project,
			eq(projectHourlyStats.projectId, tables.project.id),
		)
		.where(eq(tables.project.organizationId, orgId));

	const allTimeRevenueQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				eq(tables.transaction.status, "completed"),
				inArray(tables.transaction.type, [...CHAT_PLAN_TX_TYPES]),
				firstRowPerInvoiceFilter(CHAT_PLAN_TX_TYPES),
			),
		);

	const detailRefundOriginalTx = aliasedTable(
		tables.transaction,
		"chat_detail_refund_original_tx",
	);
	const allTimeRefundQuery = db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${tables.transaction.amount} AS NUMERIC)), 0)`,
		})
		.from(tables.transaction)
		.innerJoin(
			detailRefundOriginalTx,
			eq(tables.transaction.relatedTransactionId, detailRefundOriginalTx.id),
		)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
				eq(tables.transaction.status, "completed"),
				inArray(detailRefundOriginalTx.type, [...CHAT_PLAN_TX_TYPES]),
			),
		);

	const lastFailureQuery = db
		.select({
			lastFailureAt: sql<string>`MAX(${tables.paymentFailure.createdAt})`,
		})
		.from(tables.paymentFailure)
		.where(eq(tables.paymentFailure.organizationId, orgId));

	const transactionsQuery = db
		.select({
			id: tables.transaction.id,
			createdAt: tables.transaction.createdAt,
			type: tables.transaction.type,
			amount: tables.transaction.amount,
			creditAmount: tables.transaction.creditAmount,
			currency: tables.transaction.currency,
			status: tables.transaction.status,
			description: tables.transaction.description,
			relatedTransactionId: tables.transaction.relatedTransactionId,
		})
		.from(tables.transaction)
		.where(
			and(
				eq(tables.transaction.organizationId, orgId),
				or(
					inArray(tables.transaction.type, [
						"chat_plan_start",
						"chat_plan_upgrade",
						"chat_plan_downgrade",
						"chat_plan_cancel",
						"chat_plan_resume",
						"chat_plan_end",
						"chat_plan_renewal",
					]),
					// Money going back out. Without the refund rows a refunded plan
					// payment reads as a charge that was never reversed. Only refunds
					// of Lounge plan payments — a top-up or DevPass refund in the same
					// org is not part of this history.
					and(
						inArray(tables.transaction.type, [...REFUND_TRANSACTION_TYPES]),
						inArray(
							tables.transaction.relatedTransactionId,
							db
								.select({ id: tables.transaction.id })
								.from(tables.transaction)
								.where(
									and(
										eq(tables.transaction.organizationId, orgId),
										inArray(tables.transaction.type, [...CHAT_PLAN_TX_TYPES]),
									),
								),
						),
					),
				),
			),
		)
		.orderBy(desc(tables.transaction.createdAt))
		.limit(100);

	const paymentFailuresQuery = db
		.select({
			id: tables.paymentFailure.id,
			createdAt: tables.paymentFailure.createdAt,
			amount: tables.paymentFailure.amount,
			currency: tables.paymentFailure.currency,
			declineCode: tables.paymentFailure.declineCode,
			failureMessage: tables.paymentFailure.failureMessage,
			source: tables.paymentFailure.source,
		})
		.from(tables.paymentFailure)
		.where(eq(tables.paymentFailure.organizationId, orgId))
		.orderBy(desc(tables.paymentFailure.createdAt))
		.limit(50);

	// Without a current tier, eligibility hinges on a historical start; settle
	// it before the detail queries so a former non-subscriber gets a plain 404.
	const firstStartRows = org.chatPlan === "none" ? await firstStartQuery : null;
	if (firstStartRows && !firstStartRows[0]?.firstStart) {
		throw new HTTPException(404, { message: "Subscriber not found" });
	}

	const [
		owner,
		[firstStartRow],
		[tierChangesRow],
		[realCostRow],
		[allTimeCostRow],
		[allTimeRevenueRow],
		[allTimeRefundRow],
		[lastFailureRow],
		transactions,
		paymentFailures,
	] = await Promise.all([
		ownerQuery,
		firstStartRows ?? firstStartQuery,
		tierChangesQuery,
		realCostQuery,
		allTimeCostQuery,
		allTimeRevenueQuery,
		allTimeRefundQuery,
		lastFailureQuery,
		transactionsQuery,
		paymentFailuresQuery,
	]);

	const realCost = Number(realCostRow?.total ?? 0);
	const mrr = chatTierPriceOf(org.chatPlan);
	const margin = mrr - realCost;
	const allTimeCost = Number(allTimeCostRow?.total ?? 0);
	const allTimeRevenue =
		Number(allTimeRevenueRow?.total ?? 0) -
		Number(allTimeRefundRow?.total ?? 0);
	const allTimeMargin = allTimeRevenue - allTimeCost;

	const status = deriveChatStatus(
		org.chatPlan,
		org.chatPlanCancelled,
		org.chatPlanExpiresAt,
		now,
	);
	const utilizationPct =
		Number(org.chatPlanCreditsLimit) > 0
			? (Number(org.chatPlanCreditsUsed) / Number(org.chatPlanCreditsLimit)) *
				100
			: null;
	const cycleDaysIn = org.chatPlanBillingCycleStart
		? Math.max(
				0,
				Math.floor(
					(now.getTime() - org.chatPlanBillingCycleStart.getTime()) /
						(1000 * 60 * 60 * 24),
				),
			)
		: null;

	const hasPaymentIssue = org.subscriptionPaymentStatus === "past_due";

	const marginPct = mrr > 0 ? (margin / mrr) * 100 : null;

	const subscriber = {
		id: org.id,
		name: org.name,
		billingEmail: org.billingEmail,
		ownerUserId: owner[0]?.userId ?? null,
		ownerName: owner[0]?.userName ?? null,
		ownerEmail: owner[0]?.userEmail ?? null,
		tier: org.chatPlan,
		status,
		hasPaymentIssue,
		creditsUsed: String(org.chatPlanCreditsUsed),
		creditsLimit: String(org.chatPlanCreditsLimit),
		utilizationPct,
		cycleStart: org.chatPlanBillingCycleStart
			? org.chatPlanBillingCycleStart.toISOString()
			: null,
		cycleDaysIn,
		expiresAt: org.chatPlanExpiresAt
			? org.chatPlanExpiresAt.toISOString()
			: null,
		cancelled: org.chatPlanCancelled,
		mrr,
		realCost,
		margin,
		marginPct,
		allTimeRevenue,
		allTimeCost,
		allTimeMargin,
		subscribedSince: firstStartRow?.firstStart
			? new Date(firstStartRow.firstStart).toISOString()
			: null,
		tierChanges: Number(tierChangesRow?.count ?? 0),
		lastPaymentFailureAt: lastFailureRow?.lastFailureAt
			? new Date(lastFailureRow.lastFailureAt).toISOString()
			: null,
		createdAt: org.createdAt.toISOString(),
	};

	const refundOriginalsById = await loadRefundOriginals(transactions, orgId);

	return c.json({
		subscriber,
		transactions: transactions.map((t) => ({
			id: t.id,
			createdAt: t.createdAt.toISOString(),
			type: t.type,
			amount: t.amount ?? null,
			creditAmount: t.creditAmount ?? null,
			currency: t.currency,
			status: t.status,
			description: describeTransaction(t, refundOriginalsById),
		})),
		paymentFailures: paymentFailures.map((p) => ({
			id: p.id,
			createdAt: p.createdAt.toISOString(),
			amount: p.amount ?? null,
			currency: p.currency,
			declineCode: p.declineCode ?? null,
			failureMessage: p.failureMessage ?? null,
			source: p.source ?? null,
		})),
	});
});

export default admin;
