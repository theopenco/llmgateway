import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	bytea,
	check,
	decimal,
	index,
	integer,
	json,
	jsonb,
	snakeCase,
	real,
	text,
	timestamp,
	unique,
	uniqueIndex,
} from "drizzle-orm/pg-core";
import { customAlphabet } from "nanoid";

import {
	ORGANIZATION_BLOCK_CATEGORIES,
	type OrganizationBlockCategory,
} from "@llmgateway/shared/account-block";

import { logErrorSql, rootModelIdSql } from "./log-filters.js";

import type {
	gatewayContentFilterEvaluationSchema,
	gatewayContentFilterResponseSchema,
} from "./log-payloads.js";
import type { errorDetails, tools, toolChoice, toolResults } from "./types.js";
import type {
	Quantization,
	ProviderApiFormat,
	RequestApiFormat,
	ToolChoiceMode,
	WebSearchFormat,
	ProviderAccessRestriction,
	ProviderComplianceAttestation,
	ProviderCompliancePolicy,
} from "@llmgateway/models";
import type {
	AbuseReportCategory,
	AbuseReportStatus,
} from "@llmgateway/shared/abuse-report";
import type {
	DecisionAnswer,
	DecisionInputImage,
	DecisionQuestion,
	DecisionUsage,
} from "@llmgateway/shared/decision-studio";
import type { DynamicRouteGraph } from "@llmgateway/shared/dynamic-route";
import type {
	EmailCategory,
	NotificationCategory,
} from "@llmgateway/shared/email-unsubscribe";
import type { FlaggedPayloadImageHash } from "@llmgateway/shared/flagged-payload";
import type { AlertAudience } from "@llmgateway/shared/organization-roles";
import type { SharedSessionsConfig } from "@llmgateway/shared/shared-sessions";
import type { SmartRoutingConfig } from "@llmgateway/shared/smart-routing";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type z from "zod";

export const UnifiedFinishReason = {
	COMPLETED: "completed",
	LENGTH_LIMIT: "length_limit",
	CONTENT_FILTER: "content_filter",
	TOOL_CALLS: "tool_calls",
	GATEWAY_ERROR: "gateway_error",
	UPSTREAM_ERROR: "upstream_error",
	CLIENT_ERROR: "client_error",
	CANCELED: "canceled",
	UNKNOWN: "unknown",
} as const;

export type UnifiedFinishReason =
	(typeof UnifiedFinishReason)[keyof typeof UnifiedFinishReason];

const generate = customAlphabet(
	"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
);

export const shortid = (size = 20) => generate(size);

export interface AbuseIpReport {
	ipAddress: string;
	abuseConfidenceScore: number;
	totalReports?: number;
	countryCode?: string | null;
	usageType?: string | null;
	isp?: string | null;
	domain?: string | null;
	isTor?: boolean;
	lastReportedAt?: string | null;
}

export const user = snakeCase.table(
	"user",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text(),
		email: text().notNull().unique(),
		emailVerified: boolean().notNull().default(false),
		image: text(),
		onboardingCompleted: boolean().notNull().default(false),
		newsletterSubscribed: boolean().notNull().default(false),
		// The address a sign-up ticked the newsletter box for. Its confirmation
		// email waits until this address is confirmed and clears the field.
		newsletterRequestedFor: text(),
		status: text({
			enum: ["active", "deactivated"],
		})
			.notNull()
			.default("active"),
		blockReason: text(),
		// High-risk flag raised when the sign-up or email-verification request came
		// from an IP that AbuseIPDB reports as abusive. A flagged user cannot buy
		// credits or run inference in any of their organizations (mirrored onto
		// `organization.riskFlagged`) until an admin approves them, which sets the
		// status to "approved" and never flags them again.
		riskStatus: text({
			enum: ["none", "flagged", "approved"],
		})
			.notNull()
			.default("none"),
		riskFlaggedAt: timestamp(),
		riskFlagSource: text({
			enum: ["signup", "email_verification"],
		}),
		riskFlagIp: text(),
		riskFlagDetails: json().$type<AbuseIpReport>(),
		riskReviewedAt: timestamp(),
		riskReviewedBy: text(),
		riskArchivedAt: timestamp(),
		// DevPass public profile. `username` is the public URL slug
		// (/profiles/:username) and is null until the user claims one.
		username: text().unique(),
		profilePublic: boolean().notNull().default(false),
		profileHidePicture: boolean().notNull().default(false),
		bio: text(),
		githubUsername: text(),
		xUsername: text(),
		// Manual override, set by admins, of how many regular organizations the
		// user can belong to. Null = the default (DEFAULT_USER_ORGANIZATION_LIMIT).
		organizationLimit: integer(),
	},
	(table) => [
		index("user_created_at_verified_idx").on(
			table.createdAt,
			table.emailVerified,
		),
		// Admin "Flagged accounts" listing. Partial so the index only carries the
		// handful of reviewed accounts, not every user row.
		index("user_risk_status_idx")
			.on(table.riskStatus, table.riskFlaggedAt)
			.where(sql`risk_status <> 'none'`),
	],
);

export const userFavoriteModel = snakeCase.table(
	"user_favorite_model",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		modelId: text().notNull(),
	},
	(table) => [
		uniqueIndex("user_favorite_model_user_id_model_id_unique").on(
			table.userId,
			table.modelId,
		),
	],
);

export const modelRating = snakeCase.table(
	"model_rating",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		modelId: text().notNull(),
		rating: integer().notNull(),
		comment: text(),
	},
	(table) => [
		uniqueIndex("model_rating_user_id_model_id_unique").on(
			table.userId,
			table.modelId,
		),
		index("model_rating_model_id_idx").on(table.modelId),
		check(
			"model_rating_rating_check",
			sql`${table.rating} >= 1 AND ${table.rating} <= 5`,
		),
	],
);

export const session = snakeCase.table(
	"session",
	{
		id: text().primaryKey().$defaultFn(shortid),
		expiresAt: timestamp().notNull().defaultNow(),
		token: text().notNull().unique(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		ipAddress: text(),
		userAgent: text(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(table) => [index("session_user_id_idx").on(table.userId)],
);

/**
 * Retained sign-in record: one row per user, address and user agent. Unlike
 * `session`, it survives sign-out, session expiry and an account block, so
 * admins keep the addresses of blocked accounts. Staff only.
 */
export const signInRecord = snakeCase.table(
	"sign_in_record",
	{
		id: text().primaryKey().$defaultFn(shortid),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		ipAddress: text().notNull(),
		userAgent: text().notNull().default(""),
		firstSeenAt: timestamp().notNull().defaultNow(),
		lastSeenAt: timestamp().notNull().defaultNow(),
		// Blocked-address review flag: this address was also used by a
		// deactivated account. Never blocks; see BLOCKED_ADDRESS_FLAG_SETTING_ID.
		flaggedAt: timestamp(),
		flagSource: text({ enum: ["signup", "signin"] }),
		flagMatchedUserId: text(),
		flagReviewedAt: timestamp(),
		flagReviewedByUserId: text(),
	},
	(table) => [
		uniqueIndex("sign_in_record_user_ip_ua_idx").on(
			table.userId,
			table.ipAddress,
			table.userAgent,
		),
		index("sign_in_record_ip_address_idx").on(table.ipAddress),
		index("sign_in_record_last_seen_at_idx").on(table.lastSeenAt),
		index("sign_in_record_flagged_at_idx")
			.on(table.flaggedAt)
			.where(sql`flagged_at is not null`),
	],
);

export { ORGANIZATION_BLOCK_CATEGORIES };
export type { OrganizationBlockCategory };

export const ORGANIZATION_BLOCK_SOURCES = [
	"admin",
	"admin_bulk",
	"admin_disable",
	// Another organization whose only members were blocked with the parent.
	"member_cascade",
] as const;

export type OrganizationBlockSource =
	(typeof ORGANIZATION_BLOCK_SOURCES)[number];

/**
 * One row per admin block of an organization, with the internal category and
 * comment the admin must give. Staff only: no customer-facing route,
 * audit log entry, invoice or email may read it (organization-block-privacy.spec.ts).
 */
export const organizationBlock = snakeCase.table(
	"organization_block",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		category: text({ enum: ORGANIZATION_BLOCK_CATEGORIES }).notNull(),
		internalComment: text().notNull(),
		// The customer-visible reason this block set, if any.
		customerReason: text(),
		source: text({ enum: ORGANIZATION_BLOCK_SOURCES }).notNull(),
		blockedByUserId: text(),
		parentBlockId: text(),
		// Members this block switched from active to deactivated. While it is open
		// it also answers for those a lifted block left to it.
		deactivatedUserIds: text()
			.array()
			.notNull()
			.default(sql`'{}'::text[]`),
		unblockedAt: timestamp(),
		unblockedByUserId: text(),
		unblockComment: text(),
	},
	(table) => [
		index("organization_block_organization_id_idx").on(
			table.organizationId,
			table.createdAt,
		),
		index("organization_block_parent_block_id_idx").on(table.parentBlockId),
	],
);

/** Staff-only notes on an organization. */
export const organizationNote = snakeCase.table(
	"organization_note",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		authorUserId: text(),
		category: text({ enum: ORGANIZATION_BLOCK_CATEGORIES }),
		body: text().notNull(),
	},
	(table) => [
		index("organization_note_organization_id_idx").on(
			table.organizationId,
			table.createdAt,
		),
	],
);

export const account = snakeCase.table(
	"account",
	{
		id: text().primaryKey().$defaultFn(shortid),
		accountId: text().notNull(),
		providerId: text().notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		accessToken: text(),
		refreshToken: text(),
		idToken: text(),
		accessTokenExpiresAt: timestamp(),
		refreshTokenExpiresAt: timestamp(),
		scope: text(),
		password: text(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [index("account_user_id_idx").on(table.userId)],
);

export const verification = snakeCase.table("verification", {
	id: text().primaryKey().$defaultFn(shortid),
	identifier: text().notNull(),
	value: text().notNull(),
	expiresAt: timestamp().notNull().defaultNow(),
	createdAt: timestamp(),
	updatedAt: timestamp().$onUpdate(() => new Date()),
});

export const deviceCode = snakeCase.table(
	"device_code",
	{
		id: text().primaryKey().$defaultFn(shortid),
		deviceCode: text().notNull().unique(),
		userCode: text().notNull().unique(),
		userId: text().references(() => user.id, { onDelete: "cascade" }),
		expiresAt: timestamp().notNull(),
		status: text().notNull(),
		lastPolledAt: timestamp(),
		pollingInterval: integer(),
		clientId: text(),
		scope: text(),
	},
	(table) => [index("device_code_expires_at_idx").on(table.expiresAt)],
);

export const organization = snakeCase.table(
	"organization",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		// Organization logo shown in the dashboard org switcher, stored as a
		// small base64 data URL (raster image only, resized client-side) so no
		// object storage is needed. Null = no logo, UI falls back to initials.
		logo: text(),
		// Opaque, random per-organization identifier forwarded to providers as the
		// abuse-attribution identifier (OpenAI `safety_identifier`, Anthropic
		// `metadata.user_id`), stable across API keys and key rotation. Unique, so
		// a provider abuse report maps back to exactly one organization. Not the
		// org id, which appears in dashboard URLs and API responses.
		safetyIdentifier: text()
			.notNull()
			.default(sql`'org_' || replace(gen_random_uuid()::text, '-', '')`),
		billingEmail: text().notNull(),
		billingCompany: text(),
		billingAddress: text(),
		billingTaxId: text(),
		billingNotes: text(),
		stripeCustomerId: text().unique(),
		stripeSubscriptionId: text().unique(),
		credits: decimal().notNull().default("0"),
		autoTopUpEnabled: boolean().notNull().default(false),
		autoTopUpThreshold: decimal().default("10"),
		autoTopUpAmount: decimal().default("10"),
		plan: text({
			enum: ["free", "pro", "enterprise"],
		})
			.notNull()
			.default("free"),
		planExpiresAt: timestamp(),
		// Start of the current plan term, set by admins alongside `planExpiresAt`
		// when an enterprise agreement is booked. The pair is what marks a plan
		// term as deliberately booked: `planExpiresAt` alone is also written by
		// Stripe as a legacy Pro renewal date, so a term countdown is only ever
		// rendered when both dates are present (see `getOrganizationTerm`).
		planStartedAt: timestamp(),
		// Manual seat-limit override set by admins. Null = use the plan default
		// (free/pro = 5, enterprise = 100). When set, this takes precedence for
		// both display and enforcement of the team-member cap.
		seats: integer(),
		// Manual API-key-limit override set by admins. Null = use the plan default
		// (free = 5, pro = 20, enterprise = 500). When set, this takes precedence
		// for both display and enforcement of the org-wide API-key cap (total
		// active developer keys across all of the org's projects).
		apiKeyLimit: integer(),
		// Manual project-limit override set by admins. Null = use the plan default
		// (free/pro = 10, enterprise = 250). When set, this takes precedence for
		// enforcement of the org-wide cap on non-deleted projects.
		projectLimit: integer(),
		// Enterprise feature keys (ENTERPRISE_FEATURES in @llmgateway/shared)
		// granted on the hosted service. Explicit and frozen: keys added later are
		// not granted automatically. NULL or empty = none.
		enterpriseFeatures: text().array(),
		subscriptionCancelled: boolean().notNull().default(false),
		trialStartDate: timestamp(),
		trialEndDate: timestamp(),
		isTrialActive: boolean().notNull().default(false),
		retentionLevel: text({
			enum: ["retain", "none"],
		})
			.notNull()
			.default("none"),
		// Enterprise provider compliance guardrails. When enabled, the gateway
		// only routes to providers meeting the required certifications/data
		// policies. Null = no policy configured.
		providerCompliancePolicy: json().$type<ProviderCompliancePolicy>(),
		// Provider/model allow or deny list set by LLM Gateway staff in the admin
		// dashboard, enforced by the gateway as a ceiling over IAM rules. The
		// organization cannot edit it. Null = no restriction.
		providerAccessRestriction: json().$type<ProviderAccessRestriction>(),
		// Enterprise smart-routing ("smart" model) configuration: which models the
		// gateway may pick from and which classifier ranks the request. Null =
		// the built-in default candidate set and no classifier. Projects may
		// override it with their own column.
		smartRoutingConfig: json().$type<SmartRoutingConfig>(),
		// Delivery of compliance alerts (watched models becoming available,
		// providers no longer meeting the policy). Null = alerts not configured.
		complianceAlertSettings: json().$type<ComplianceAlertSettings>(),
		// Enterprise Google SSO auto-join. When set, users signing in via Google
		// with a verified email at this domain are auto-added to the org as
		// "developer". Stored lowercase, no leading "@". Unique so a domain can
		// only be claimed by one organization.
		ssoAutoJoinDomain: text(),
		// The auto-join domain the org proved with a DNS TXT record (or set while
		// SSO domain verification was not required). Proof counts only while it
		// equals ssoAutoJoinDomain, so a domain changed without proof (e.g. by an
		// older release) is not trusted. A domain on one of the org's verified SSO
		// connections counts as proven without this.
		ssoAutoJoinVerifiedDomain: text(),
		// Engine the gateway searches with for providers without native web
		// search (GATEWAY_WEB_SEARCH_ENGINES). Null = the default engine.
		webSearchEngine: text(),
		status: text({
			enum: ["active", "inactive", "deleted"],
		}).default("active"),
		blockReason: text(),
		// Mirror of the AbuseIPDB high-risk flag on the member who created this
		// organization (see `user.riskStatus`). Denormalized because the gateway
		// already loads the organization on every request, so inference can be
		// rejected without a second lookup. Credit purchases are blocked too.
		riskFlagged: boolean().notNull().default(false),
		// Legal hold: set for one year when a flagged payload of this organization
		// is reported (18 U.S.C. 2258A(h)), extendable by a platform admin. While it
		// is in the future, retention cleanup skips the organization's logs,
		// flagged payloads and batch files, and the organization and its members'
		// accounts cannot be deleted.
		legalHoldUntil: timestamp(),
		referralEarnings: decimal().notNull().default("0"),
		// When enabled, organizations referred by this org receive a bonus on
		// their first credit top-up. Configurable only via the admin dashboard.
		referralBonusEnabled: boolean().notNull().default(false),
		// Percentage bonus applied to the referred org's first top-up (e.g. 50 = 50%).
		referralBonusPercent: decimal().notNull().default("50"),
		// Lets an organization refer others without the usual minimum of net
		// paid top-ups (REFERRAL_MIN_NET_TOP_UPS_USD). Active and risk checks
		// still apply. Set only by a platform admin.
		referralUnlocked: boolean().notNull().default(false),
		// Data streams (SIEM forwarding and log export) are opened per
		// organization by a platform admin, and request-log export separately:
		// it reads the `log` table on a schedule, so each org is sized first.
		dataStreamsEnabled: boolean().notNull().default(false),
		requestLogExportEnabled: boolean().notNull().default(false),
		// Set by a platform admin: the gateway forwards this organization's requests
		// to the one at BLOOD_GATEWAY_URL.
		bloodGatewayEnabled: boolean().notNull().default(false),
		paymentFailureCount: integer().notNull().default(0),
		lastPaymentFailureAt: timestamp(),
		paymentFailureStartedAt: timestamp(),
		// Payment state of this org's subscription-backed plan. Renewal dates only
		// advance after a paid invoice; this separately records dunning so an unpaid
		// renewal is visible without pretending the next cycle has started.
		subscriptionPaymentStatus: text({
			enum: ["current", "past_due"],
		})
			.notNull()
			.default("current"),
		// Admin-set trust-tier pin (0-4). When set it takes precedence over the
		// computed age/spend tier everywhere (RPM multiplier, spend caps, top-up
		// allowance) — both to hold an abusive org down and to lift a vetted org
		// up. NULL = automatic ladder.
		trustTierOverride: integer(),
		// Admin-set gateway content filter tier pin (0-4): 0-2 strict, 3+ lenient.
		// NULL = follows the trust tier above.
		contentFilterTierOverride: integer(),
		// When true the gateway content filter still samples and logs this org's
		// requests but never blocks them.
		contentFilterLogOnly: boolean().notNull().default(false),
		// When true the gateway runs no content filter at all for this org: no
		// moderation call, verdict, flagged payload or child-safety review. For
		// organizations covered by a provider zero-data-retention agreement.
		contentFilterExempt: boolean().notNull().default(false),
		// Organization kind:
		// - "default": regular dashboard/team org.
		// - "devpass": per-user personal org backing the Dev Plans (DevPass) product.
		// - "chat": dedicated per-user "Chat" org backing lounge.llmgateway.io.
		// "devpass" and "chat" orgs are hidden from the dashboard org switcher and
		// cannot be deleted or managed as team orgs.
		kind: text({
			enum: ["default", "chat", "devpass"],
		})
			.notNull()
			.default("default"),
		devPlan: text({
			enum: ["none", "lite", "pro", "max"],
		})
			.notNull()
			.default("none"),
		devPlanCreditsUsed: decimal().notNull().default("0"),
		devPlanCreditsLimit: decimal().notNull().default("0"),
		// Opt-in pay-as-you-go overflow: when true and the monthly dev-plan
		// allowance is exhausted, requests keep flowing and bill against the
		// org's regular `credits` balance instead of being rejected. Off by
		// default so a plan's allowance stays a hard cap unless the user asks.
		devPlanPaygEnabled: boolean().notNull().default(false),
		devPlanPremiumCreditsUsed: decimal().notNull().default("0"),
		devPlanPremiumWeekStart: timestamp(),
		// Rolling 24-hour pacing window on the monthly allowance, the same
		// shape as the premium weekly pair above. The limit derives from
		// devPlanCreditsLimit × DEV_PLAN_DAILY_PERCENT, so only usage and
		// window start are stored.
		devPlanDailyCreditsUsed: decimal().notNull().default("0"),
		devPlanDayStart: timestamp(),
		// Purchased Reset Passes still unredeemed, tracked per tier bought.
		// Redeeming one instantly restores the full weekly premium-model
		// allowance, but a pass is only redeemable while the org is on the
		// tier it was purchased for — a Lite pass can't reset the larger
		// Pro/Max allowance. Purchases survive plan changes and even a plan
		// ending (they apply again on resubscribing to that tier).
		devPlanResetPassesLite: integer().notNull().default(0),
		devPlanResetPassesPro: integer().notNull().default(0),
		devPlanResetPassesMax: integer().notNull().default(0),
		// Plan-included Reset Passes consumed in the current billing cycle.
		// The per-cycle grant comes from DEV_PLAN_INCLUDED_RESET_PASSES; this
		// counter clears on subscribe/upgrade/renewal (included passes don't
		// roll over).
		devPlanIncludedResetPassesUsed: integer().notNull().default(0),
		devPlanBillingCycleStart: timestamp(),
		// Lease held while a dev plan upgrade request is in flight, guarding
		// against a double charge from racing requests (e.g. a double-clicked
		// confirm). Claimed atomically before any Stripe call and cleared when the
		// request completes (success or failure). A lease leaked by a request that
		// died mid-flight expires after a staleness window, so it can never block
		// upgrades until the next billing cycle.
		devPlanTierChangeClaimedAt: timestamp(),
		devPlanStripeSubscriptionId: text().unique(),
		devPlanCancelled: boolean().notNull().default(false),
		devPlanExpiresAt: timestamp(),
		// A scheduled downgrade to a lower tier. Downgrades apply at the next
		// renewal, so `devPlan` (and the current cycle's credits) stay on the
		// higher tier until then; this holds the tier the subscription will move
		// to at renewal. Null means no pending downgrade. The renewal webhook
		// applies it and clears it. Upgrades take effect immediately and never set
		// this.
		devPlanPendingTier: text({ enum: ["lite", "pro", "max"] }),
		devPlanCycle: text({ enum: ["monthly", "annual"] })
			.notNull()
			.default("monthly"),
		// Default processing tier for dev-plan (DevPass) routing. "flex" opts
		// requests into cheaper flex processing (where the selected provider
		// supports it) to save on plan credits; "default" is standard processing.
		// A service_tier set explicitly on the request always wins.
		devPlanServiceTier: text({ enum: ["default", "flex"] })
			.notNull()
			.default("default"),
		// When false (default), DevPass invoices use the owner's default-org
		// billing details. When true, the DevPass org's own billing* fields below
		// are used as a custom override for DevPass invoices.
		devPlanBillingOverride: boolean().notNull().default(false),
		// Fingerprint of the card used to subscribe to a dev plan. Used to
		// prevent a single card from claiming the DevPass usage allowance from
		// multiple personal organizations.
		devPlanCardFingerprint: text(),
		// Chat Plans fields (for lounge.llmgateway.io subscribers)
		chatPlan: text({
			enum: ["none", "starter", "plus", "pro"],
		})
			.notNull()
			.default("none"),
		chatPlanCreditsUsed: decimal().notNull().default("0"),
		chatPlanCreditsLimit: decimal().notNull().default("0"),
		chatPlanBillingCycleStart: timestamp(),
		chatPlanStripeSubscriptionId: text().unique(),
		chatPlanCancelled: boolean().notNull().default(false),
		chatPlanExpiresAt: timestamp(),
		chatPlanCycle: text({ enum: ["monthly"] })
			.notNull()
			.default("monthly"),
		// Same one-card-one-org policy as dev plans.
		chatPlanCardFingerprint: text(),
		// Last top-up amount (used for low balance alert thresholds)
		lastTopUpAmount: decimal(),
		// Addresses for credit balance alerts (members' verified emails or the
		// billing email). Null or empty = the default org recipient.
		creditAlertRecipients: text().array(),
		// Accrued developer margin from end-user credit top-ups (embeddable SDK).
		// Internal liability tracked here; paid out to the developer's connected
		// Stripe account via Stripe Connect transfers.
		endUserMarginBalance: decimal().notNull().default("0"),
		// The developer's connected Stripe account (Express) used to pay out their
		// accrued end-user margin. Null until they onboard.
		stripeConnectAccountId: text().unique(),
		stripeConnectOnboarded: boolean().notNull().default(false),
		// Org-wide default budget applied to every "developer" member. A member's
		// own per-member budget (on user_organization) overrides these field by
		// field. null = no default. Same shape as the per-member budget.
		defaultDeveloperMaxApiKeys: integer(),
		defaultDeveloperUsageLimit: decimal(),
		defaultDeveloperPeriodUsageLimit: decimal(),
		defaultDeveloperPeriodUsageDurationValue: integer(),
		defaultDeveloperPeriodUsageDurationUnit: text({
			enum: ["hour", "day", "week", "month"],
		}),
		// Maximum API key lifetime in days (enterprise access control). New and
		// reactivated keys must expire within this window; null = no limit.
		maxApiKeyLifetimeDays: integer(),
	},
	(table) => [
		index("organization_created_at_idx").on(table.createdAt),
		index("organization_dev_plan_card_fingerprint_idx").on(
			table.devPlanCardFingerprint,
		),
		// Unique so the one-card-one-org rule holds even if concurrent webhook
		// handlers race past the application-level dedupe check. NULLs (orgs
		// without a chat plan) are distinct in Postgres, so this only constrains
		// active fingerprints.
		uniqueIndex("organization_chat_plan_card_fingerprint_uidx").on(
			table.chatPlanCardFingerprint,
		),
		// A given SSO auto-join domain can only be claimed by one organization.
		// NULLs are distinct in Postgres, so this only constrains configured domains.
		uniqueIndex("organization_sso_auto_join_domain_uidx").on(
			table.ssoAutoJoinDomain,
		),
		// Reverse lookup for provider abuse reports, which quote the identifier.
		uniqueIndex("organization_safety_identifier_uidx").on(
			table.safetyIdentifier,
		),
	],
);

// Stable Stripe card identifiers retained after the card itself is detached.
// This preserves the one-card-per-DevPass-account rule without storing card
// details locally.
export const devPlanCardFingerprintHistory = snakeCase.table(
	"dev_plan_card_fingerprint_history",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		fingerprint: text().notNull().unique(),
	},
	(table) => [
		index("dev_plan_card_fingerprint_history_organization_id_idx").on(
			table.organizationId,
		),
	],
);

// Enterprise developer teams. Team policies are evaluated dynamically so
// membership changes take effect without copying settings onto each member.
export const organizationTeam = snakeCase.table(
	"organization_team",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text().notNull(),
		// The org's fallback team: developers joining without an explicit or
		// SCIM-mapped team are assigned here (see lib/sso-teams.ts).
		isDefault: boolean().notNull().default(false),
		maxApiKeys: integer(),
		usageLimit: decimal(),
		periodUsageLimit: decimal(),
		periodUsageDurationValue: integer(),
		periodUsageDurationUnit: text({
			enum: ["hour", "day", "week", "month"],
		}),
	},
	(table) => [
		index("organization_team_organization_id_idx").on(table.organizationId),
		uniqueIndex("organization_team_org_name_uidx").on(
			table.organizationId,
			sql`lower(${table.name})`,
		),
		uniqueIndex("organization_team_org_default_uidx")
			.on(table.organizationId)
			.where(sql`${table.isDefault}`),
	],
);

export const referral = snakeCase.table(
	"referral",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		referrerOrganizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		referredOrganizationId: text()
			.notNull()
			.unique()
			.references(() => organization.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("referral_referrer_organization_id_idx").on(
			table.referrerOrganizationId,
		),
	],
);

/**
 * Every transaction type that records money going back to a customer.
 * `credit_refund` is a credit top-up refund (and every refund recorded before
 * `subscription_refund` existed); `subscription_refund` is a plan refund. Any
 * query that nets or aggregates refunds must match both.
 */
export const REFUND_TRANSACTION_TYPES = [
	"credit_refund",
	"subscription_refund",
] as const;

// Channels a `transaction.paymentMethod` can record. Plain text column, so
// adding a value needs no migration.
export const transactionPaymentMethods = [
	"wire",
	"crypto",
	"paypal",
	"other",
	"card",
] as const;

export type TransactionPaymentMethod =
	(typeof transactionPaymentMethods)[number];

export const transaction = snakeCase.table(
	"transaction",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		type: text({
			enum: [
				"subscription_start",
				"subscription_cancel",
				"subscription_end",
				"credit_topup",
				"credit_refund",
				// Refund of a plan/subscription charge (dev plan, chat plan, legacy
				// subscription) — recorded for revenue reporting only; never touches
				// organization.credits, unlike credit_refund.
				"subscription_refund",
				"credit_gift",
				// Credits granted by an administrator against a payment that was
				// received outside Stripe (wire transfer, crypto, …). Unlike
				// `credit_gift` real money changed hands, so both `amount` (dollars
				// received) and `creditAmount` (credits granted) are set and the row
				// counts toward revenue. `paymentMethod` records the channel.
				"credit_manual_payment",
				// Revenue from a negotiated enterprise contract. This is accounting
				// only: `amount` records the payment while `creditAmount` stays null,
				// so the deal never changes the organization's credit balance.
				"enterprise_license_fee",
				"dev_plan_start",
				"dev_plan_upgrade",
				"dev_plan_downgrade",
				"dev_plan_cancel",
				// Written when a cancelled-at-period-end dev plan is resumed, so
				// cancel/resume flip-flops read as pairs in the subscription history
				// instead of a run of bare cancels. Bookkeeping only: no amount, no
				// credits.
				"dev_plan_resume",
				"dev_plan_end",
				"dev_plan_renewal",
				// One-time purchase of a DevPass Reset Pass (weekly premium
				// allowance reset). `amount` is the real dollars paid;
				// `creditAmount` is null (no credits are granted).
				"dev_plan_reset_pass",
				// Free Reset Pass granted as the reward for a quarterly model-survey
				// response. `amount` is "0" (nothing is charged) and `creditAmount`
				// is null. A separate type so reset-pass revenue analytics, which
				// count "dev_plan_reset_pass", are unaffected by reward grants.
				"dev_plan_reset_pass_reward",
				// DevPass Reset Pass(es) gifted by an administrator. Pure
				// bookkeeping: `amount` and `creditAmount` are both null — no
				// dollars change hands and no credits are granted, so the row
				// never counts toward revenue or the credits economy.
				"dev_plan_reset_pass_gift",
				"chat_plan_start",
				"chat_plan_upgrade",
				"chat_plan_downgrade",
				"chat_plan_cancel",
				"chat_plan_resume",
				"chat_plan_end",
				"chat_plan_renewal",
				// LLM SDK end-user wallet flows.
				"end_user_topup",
				"end_user_margin_accrual",
				"end_user_refund",
				"end_user_margin_payout",
				// Developer-funded bonus credited to an end-user wallet on top-up,
				// debited from the developer org's credit balance.
				"end_user_bonus",
			],
		}).notNull(),
		amount: decimal(),
		creditAmount: decimal(),
		currency: text().notNull().default("USD"),
		status: text({
			enum: ["pending", "completed", "failed"],
		})
			.notNull()
			.default("completed"),
		stripePaymentIntentId: text(),
		stripeInvoiceId: text(),
		stripeRefundId: text(),
		description: text(),
		relatedTransactionId: text(),
		refundReason: text(),
		// Referral earnings this refund took back from the referrer, so a refund
		// that fails later can return exactly that amount.
		referralClawback: decimal(),
		// Payment channel, set on `credit_manual_payment` and
		// `enterprise_license_fee` rows so revenue can be reconciled per channel.
		// `card` marks an enterprise fee charged to a saved card through a Stripe
		// invoice (recorded by the invoice webhook). Other Stripe-settled rows
		// leave this null — the payment method lives in Stripe.
		paymentMethod: text({
			enum: transactionPaymentMethods,
		}),
		// Free-form identifier for the payment on its own channel — a bank wire
		// reference, an on-chain transaction hash, a PayPal transaction id. Set
		// only on manually recorded payment rows, so revenue can be traced back to
		// the money that paid for it without digging through the description.
		externalReference: text(),
	},
	(table) => [
		index("transaction_organization_id_idx").on(table.organizationId),
		index("transaction_status_created_at_idx").on(
			table.status,
			table.createdAt,
		),
		index("transaction_organization_type_idx").on(
			table.organizationId,
			table.type,
		),
		// Serves the top-up velocity gate's rolling-window SUM
		// (org + created_at range over credit_topup rows) without scanning an
		// org's full transaction history.
		index("transaction_org_topup_created_at_idx")
			.on(table.organizationId, table.createdAt)
			.where(sql`${table.type} = 'credit_topup'`),
		uniqueIndex("transaction_stripe_refund_id_unique")
			.on(table.stripeRefundId)
			.where(sql`${table.stripeRefundId} IS NOT NULL`),
		uniqueIndex("transaction_stripe_invoice_id_unique")
			.on(table.stripeInvoiceId)
			.where(sql`${table.stripeInvoiceId} IS NOT NULL`),
		// Backstop for top-up idempotency: at most one completed credit_topup
		// row per PaymentIntent, even if app-level locking is bypassed. Failed
		// attempts don't count, so a payment can fail and later succeed.
		uniqueIndex("transaction_credit_topup_payment_intent_unique")
			.on(table.stripePaymentIntentId)
			.where(
				sql`${table.type} = 'credit_topup' AND ${table.status} = 'completed'`,
			),
	],
);

export const devPlanCancellationFeedback = snakeCase.table(
	"dev_plan_cancellation_feedback",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		devPlanStripeSubscriptionId: text().notNull(),
		previousDevPlan: text({
			enum: ["lite", "pro", "max"],
		}),
		// Mirrors DEV_PLAN_CANCELLATION_REASONS in @llmgateway/shared.
		reason: text({
			enum: [
				"too_expensive",
				"not_using_enough",
				"allowance_too_small",
				"tool_not_supported",
				"missing_features",
				"switched_alternative",
				"just_testing",
				"other",
			],
		}).notNull(),
		comments: text(),
	},
	(table) => [
		uniqueIndex("dev_plan_cancellation_feedback_org_sub_unique").on(
			table.organizationId,
			table.devPlanStripeSubscriptionId,
		),
	],
);

export const chatPlanCancellationFeedback = snakeCase.table(
	"chat_plan_cancellation_feedback",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		chatPlanStripeSubscriptionId: text().notNull(),
		previousChatPlan: text({
			enum: ["starter", "plus", "pro"],
		}),
		reason: text({
			enum: [
				"too_expensive",
				"missing_features",
				"not_using_enough",
				"switched_alternative",
				"other",
			],
		}).notNull(),
		comments: text(),
	},
	(table) => [
		uniqueIndex("chat_plan_cancellation_feedback_org_sub_unique").on(
			table.organizationId,
			table.chatPlanStripeSubscriptionId,
		),
	],
);

// Which product a self-service refund was issued against, so feedback can be
// read per surface without joining back to the transaction type.
export const REFUND_FEEDBACK_KINDS = ["credits", "devpass", "chat"] as const;

export type RefundFeedbackKind = (typeof REFUND_FEEDBACK_KINDS)[number];

export const REFUND_FEEDBACK_REASONS = [
	"not_working",
	"missing_features",
	"too_expensive",
	"bought_by_mistake",
	"switched_alternative",
	"other",
] as const;

// "Why are you refunding?" answer collected right before a self-service refund
// is issued: a required category plus optional freeform details. One row per
// refunded transaction.
export const refundFeedback = snakeCase.table(
	"refund_feedback",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		transactionId: text()
			.notNull()
			.references(() => transaction.id, { onDelete: "cascade" }),
		kind: text({ enum: REFUND_FEEDBACK_KINDS }).notNull(),
		reason: text({ enum: REFUND_FEEDBACK_REASONS }).notNull(),
		comments: text(),
	},
	(table) => [
		uniqueIndex("refund_feedback_transaction_id_unique").on(
			table.transactionId,
		),
		index("refund_feedback_organization_id_idx").on(table.organizationId),
		index("refund_feedback_created_at_idx").on(table.createdAt),
	],
);

// Shared literals for the model survey, consumed by the table below and the
// zod schemas in the API's model-survey routes.
export const MODEL_SURVEY_USE_CASES = [
	"agentic_coding",
	"code_completion",
	"code_review",
	"debugging",
	"writing_tests",
	"docs_and_explanations",
	"other",
] as const;

export const MODEL_SURVEY_TIERS = ["lite", "pro", "max"] as const;

// One DevPass member's yearly-survey verdict on a coding model they have
// genuinely used through the gateway. Powers the annual public model-value
// report (/data/<year> on the DevPass site). Responses are usage-verified:
// the API only accepts one when the member's DevPass org has enough recent
// requests on the model, and `requestCount` snapshots that usage.
export const modelSurveyResponse = snakeCase.table(
	"model_survey_response",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// Campaign period the response counts toward. The census runs in
		// quarterly waves; the yearly report aggregates all four quarters.
		year: integer().notNull(),
		quarter: integer().notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		modelId: text().notNull(),
		// 1-5: was the output worth what the model costs.
		valueScore: integer().notNull(),
		// 1-5: quality of the generated code/output.
		qualityScore: integer().notNull(),
		// 1-5: satisfaction with generation speed.
		speedScore: integer().notNull(),
		wouldRecommend: boolean().notNull(),
		primaryUseCase: text({ enum: MODEL_SURVEY_USE_CASES }).notNull(),
		comment: text(),
		// Requests the org had made on the model within the qualifying window
		// at submission time.
		requestCount: integer().notNull(),
		devPlanTier: text({ enum: MODEL_SURVEY_TIERS }).notNull(),
		// Tier of the free Reset Pass granted for this response. Null when no
		// pass was granted (only the org's first response of each quarterly
		// wave rewards; the pass stacks on any passes already held).
		rewardTier: text({ enum: MODEL_SURVEY_TIERS }),
	},
	(table) => [
		uniqueIndex("model_survey_response_user_model_period_unique").on(
			table.userId,
			table.modelId,
			table.year,
			table.quarter,
		),
		// DB-level backstop for the one-reward-per-org-per-quarter invariant
		// the submit route enforces under a row lock.
		uniqueIndex("model_survey_response_org_period_reward_unique")
			.on(table.organizationId, table.year, table.quarter)
			.where(sql`${table.rewardTier} IS NOT NULL`),
		index("model_survey_response_year_model_idx").on(table.year, table.modelId),
		index("model_survey_response_organization_id_idx").on(table.organizationId),
		check(
			"model_survey_response_quarter_check",
			sql`${table.quarter} >= 1 AND ${table.quarter} <= 4`,
		),
		check(
			"model_survey_response_value_score_check",
			sql`${table.valueScore} >= 1 AND ${table.valueScore} <= 5`,
		),
		check(
			"model_survey_response_quality_score_check",
			sql`${table.qualityScore} >= 1 AND ${table.qualityScore} <= 5`,
		),
		check(
			"model_survey_response_speed_score_check",
			sql`${table.speedScore} >= 1 AND ${table.speedScore} <= 5`,
		),
	],
);

// Mirrors `notificationCategories` / `emailCategories` in
// @llmgateway/shared/email-unsubscribe. They cannot be imported: drizzle-kit
// loads this file directly and fails on any runtime import from a workspace
// package. The assertions below fail the build if the lists ever drift.
export const notificationTypes = [
	"budget",
	"model_retirement",
	"provider_issue",
	"model_available",
	"compliance_downgrade",
	"org_limit",
	"data_stream",
	"model_price_change",
] as const;

const emailCategories = [
	...notificationTypes,
	"marketing",
	"credit_alerts",
] as const;

type SameKeys<A extends string, B extends string> = [A] extends [B]
	? [B] extends [A]
		? true
		: never
	: never;
const assertSameNotificationTypes: SameKeys<
	NotificationCategory,
	(typeof notificationTypes)[number]
> = true;
void assertSameNotificationTypes;
const assertSameEmailCategories: SameKeys<
	EmailCategory,
	(typeof emailCategories)[number]
> = true;
void assertSameEmailCategories;

/**
 * Address-level suppression list for the optional email categories. Keyed on
 * the lowercased address rather than a user id because a recipient resolved by
 * `resolveVerifiedOrgRecipient` can be `organization.billingEmail`, which need
 * not belong to a user row. Rows deliberately outlive account deletion — a
 * suppression list that forgets is not a suppression list.
 */
export const emailUnsubscribe = snakeCase.table(
	"email_unsubscribe",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		email: text().notNull(),
		category: text({ enum: emailCategories }).notNull(),
		source: text({ enum: ["one_click", "dashboard", "admin"] })
			.notNull()
			.default("one_click"),
	},
	(table) => [unique().on(table.email, table.category)],
);

export const followUpEmail = snakeCase.table(
	"follow_up_email",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		emailType: text({
			enum: [
				"no_purchase",
				"low_usage",
				"no_repurchase",
				"low_balance_20",
				"low_balance_5",
			],
		}).notNull(),
		sentTo: text().notNull(),
	},
	(table) => [unique().on(table.organizationId, table.emailType)],
);

/**
 * Dollar credit balance thresholds an organization is alerted at. A threshold
 * is due while the balance is below it and `firedAt` is null; it is marked
 * fired once an alert email went out, and re-armed (`firedAt` cleared,
 * `epoch` bumped) by a debit that starts at or above it. No rows = no
 * threshold alerts.
 */
export const creditBalanceAlert = snakeCase.table(
	"credit_balance_alert",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		threshold: decimal().notNull(),
		// Set when an alert went out, or on save when the balance is already
		// below; null = armed.
		firedAt: timestamp(),
		// Bumped on every re-arm; keys the email so a retried send dedupes.
		epoch: integer().notNull().default(0),
		// Lease held while one worker sends, so two never send the same alert;
		// the token fences the sender's final update against a successor.
		claimedAt: timestamp(),
		claimToken: text(),
		// Balance named in the pending alert, fixed per epoch so a retried send
		// repeats the same email under the same idempotency key.
		pendingBalance: decimal(),
		// Last alert that was actually sent.
		lastAlertedAt: timestamp(),
		lastAlertedBalance: decimal(),
	},
	(table) => [unique().on(table.organizationId, table.threshold)],
);

export const paymentFailure = snakeCase.table(
	"payment_failure",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userEmail: text(),
		amount: decimal(),
		currency: text().notNull().default("USD"),
		declineCode: text(),
		errorCode: text(),
		failureMessage: text(),
		stripePaymentIntentId: text(),
		source: text(), // "auto_topup" | "manual" | "checkout"
	},
	(table) => [
		index("payment_failure_organization_id_idx").on(table.organizationId),
		index("payment_failure_created_at_idx").on(table.createdAt),
		index("payment_failure_decline_code_idx").on(table.declineCode),
		unique("payment_failure_stripe_pi_idx").on(table.stripePaymentIntentId),
	],
);

export const enterpriseContactSubmission = snakeCase.table(
	"enterprise_contact_submission",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		email: text().notNull(),
		country: text().notNull(),
		size: text().notNull(),
		// ENTERPRISE_CONTACT_SEATS / ENTERPRISE_CONTACT_NEEDS in @llmgateway/shared.
		seats: text(),
		needs: text().array(),
		deployment: text({
			enum: ["self_host", "cloud", "not_sure"],
		}),
		message: text().notNull(),
		honeypot: text(),
		clientTimestampMs: text(),
		ipAddress: text(),
		userAgent: text(),
		// "unconfirmed": passed spam checks, waiting for the submitter to confirm
		// their email before it reaches sales.
		spamFilterStatus: text({
			enum: [
				"pending",
				"rejected",
				"unconfirmed",
				"delivered",
				"delivery_failed",
			],
		})
			.notNull()
			.default("pending"),
		rejectionReason: text(),
		archivedAt: timestamp(),
	},
	(table) => [
		index("enterprise_contact_submission_created_at_idx").on(table.createdAt),
		index("enterprise_contact_submission_email_idx").on(table.email),
		index("enterprise_contact_submission_status_idx").on(
			table.spamFilterStatus,
		),
		check(
			"enterprise_contact_submission_deployment_check",
			sql`${table.deployment} IS NULL OR ${table.deployment} IN ('self_host', 'cloud', 'not_sure')`,
		),
	],
);

/** Public abuse reports from `/report-abuse`, triaged in the admin queue. */
export const abuseReport = snakeCase.table(
	"abuse_report",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		category: text().$type<AbuseReportCategory>().notNull(),
		description: text().notNull(),
		requestId: text(),
		apiKeyPrefix: text(),
		url: text(),
		reporterEmail: text(),
		ipAddress: text(),
		userAgent: text(),
		// When the abuse inbox was emailed; NULL if the notification failed.
		notifiedAt: timestamp(),
		status: text().$type<AbuseReportStatus>().notNull().default("new"),
		notes: text(),
		updatedByUserId: text().references(() => user.id, {
			onDelete: "set null",
		}),
	},
	(table) => [
		index("abuse_report_status_created_at_idx").on(
			table.status,
			table.createdAt,
		),
	],
);

export const CRM_STAGES = [
	"lead",
	"qualified",
	"trial",
	"negotiation",
	"customer",
	"churned",
	"lost",
] as const;
export type CrmStage = (typeof CRM_STAGES)[number];

export const CRM_ACTIVITY_KINDS = [
	"note",
	"call",
	"email",
	"meeting",
	"task",
] as const;
export type CrmActivityKind = (typeof CRM_ACTIVITY_KINDS)[number];

export const CRM_CONTACT_ROLES = [
	"champion",
	"decision_maker",
	"economic_buyer",
	"technical",
	"procurement",
	"user",
	"blocker",
] as const;
export type CrmContactRole = (typeof CRM_CONTACT_ROLES)[number];

// Internal enterprise CRM. An account is a company, keyed by its corporate
// email domain so a contact-form lead and the trial org it later signs up
// with collapse into one record. Free-mail senders fall back to an
// `org:<id>` / `lead:<email>` key. Everything the platform already knows
// (orgs, members, usage, submissions) is derived at read time; these rows
// only hold what sales adds on top.
export const crmAccount = snakeCase.table("crm_account", {
	id: text().primaryKey().notNull(),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	displayName: text(),
	// Null = derived from platform state (lead / trial / customer).
	stage: text({ enum: CRM_STAGES }),
	ownerEmail: text(),
	priority: text({ enum: ["low", "medium", "high"] })
		.notNull()
		.default("medium"),
	// Expected annual contract value in USD.
	dealValue: decimal(),
	closeDate: timestamp(),
	website: text(),
	industry: text(),
	employeeCount: text(),
	headquarters: text(),
	linkedinUrl: text(),
	useCase: text(),
	competitors: text(),
	tags: json().$type<string[]>().notNull().default([]),
	notes: text(),
	lostReason: text(),
	// Added by hand from the CRM (outbound or referral prospect). Rows created
	// implicitly when sales annotates a derived account stay false, so an org
	// that drops out of scope never lingers as a prospect.
	manual: boolean().notNull().default(false),
});

export const crmContact = snakeCase.table(
	"crm_contact",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		accountId: text()
			.notNull()
			.references(() => crmAccount.id, { onDelete: "cascade" }),
		email: text().notNull(),
		name: text(),
		title: text(),
		role: text({ enum: CRM_CONTACT_ROLES }),
		phone: text(),
		linkedinUrl: text(),
		notes: text(),
	},
	(table) => [
		uniqueIndex("crm_contact_account_email_idx").on(
			table.accountId,
			table.email,
		),
	],
);

export const crmActivity = snakeCase.table(
	"crm_activity",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		accountId: text()
			.notNull()
			.references(() => crmAccount.id, { onDelete: "cascade" }),
		kind: text({ enum: CRM_ACTIVITY_KINDS }).notNull(),
		subject: text().notNull(),
		body: text(),
		contactEmail: text(),
		authorEmail: text(),
		// Tasks only: when it is due and when it was ticked off.
		dueAt: timestamp(),
		completedAt: timestamp(),
		// Idempotency key for activities created from another record:
		// `gmail:<messageId>` for mail sent from the CRM, `gmail-in:<messageId>`
		// for a matched outreach reply, `resend:<id>` for admin transactional
		// mail, `gcal:<uid>` for
		// held meetings, `lead:<submissionId>` for an inquiry's follow-up, so
		// repeated syncs never duplicate.
		externalRef: text(),
	},
	(table) => [
		index("crm_activity_account_id_idx").on(table.accountId, table.createdAt),
		index("crm_activity_due_at_idx")
			.on(table.dueAt)
			.where(sql`completed_at IS NULL`),
		uniqueIndex("crm_activity_external_ref_idx")
			.on(table.externalRef)
			.where(sql`external_ref IS NOT NULL`),
	],
);

export const CRM_INTEGRATION_PROVIDERS = ["gmail"] as const;
export type CrmIntegrationProvider = (typeof CRM_INTEGRATION_PROVIDERS)[number];

// A mailbox connected to the CRM by an admin. Credentials are sealed with the
// connector cipher; `shared` lets other admins send mail from it (contact@ is
// shared, personal inboxes are not). Threads and meetings with CRM contacts
// are readable from every connection.
export const crmIntegration = snakeCase.table(
	"crm_integration",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		provider: text({ enum: CRM_INTEGRATION_PROVIDERS }).notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Mailbox address.
		accountEmail: text().notNull(),
		displayName: text(),
		credentials: text().notNull(),
		shared: boolean().notNull().default(false),
	},
	(table) => [
		uniqueIndex("crm_integration_provider_email_idx").on(
			table.provider,
			table.accountEmail,
		),
	],
);

export const GROWTH_CHANNELS = [
	"cold_email",
	"newsletter",
	"directory",
	"podcast",
	"community",
	"partnership",
	"influencer",
] as const;
export type GrowthChannel = (typeof GROWTH_CHANNELS)[number];

export const GROWTH_PROSPECT_STATUSES = [
	"new",
	"contacted",
	"replied",
	"negotiating",
	"won",
	"lost",
	"unresponsive",
	// Set from Resend events and unsubscribes; sends to these are refused.
	"bounced",
	"unsubscribed",
] as const;
export type GrowthProspectStatus = (typeof GROWTH_PROSPECT_STATUSES)[number];

export const GROWTH_TOUCH_KINDS = ["sent", "reply", "note", "status"] as const;
export type GrowthTouchKind = (typeof GROWTH_TOUCH_KINDS)[number];

export interface GrowthSequenceStep {
	// Days to wait after the previous touch before this step is due.
	delayDays: number;
	subject: string;
	body: string;
}

// Outbound growth: a campaign is one outreach motion (an enterprise cold
// email sequence, a newsletter sponsorship push, a directory sweep) with the
// email steps it sends; prospects are the companies, newsletters, directories
// or communities it targets; touches log every send, reply and status change.
export const growthCampaign = snakeCase.table("growth_campaign", {
	id: text().primaryKey().notNull().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	name: text().notNull(),
	channel: text({ enum: GROWTH_CHANNELS }).notNull(),
	status: text({ enum: ["active", "paused", "done"] })
		.notNull()
		.default("active"),
	goal: text(),
	ownerEmail: text(),
	// utm_campaign appended to links sent in this campaign, for attribution.
	utmCampaign: text(),
	sequence: json().$type<GrowthSequenceStep[]>().notNull().default([]),
	// Set for campaigns created from a built-in playbook, so loading it again
	// reuses the campaign instead of creating a duplicate.
	playbookKey: text().unique(),
});

export const growthProspect = snakeCase.table(
	"growth_prospect",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		campaignId: text().references(() => growthCampaign.id, {
			onDelete: "set null",
		}),
		channel: text({ enum: GROWTH_CHANNELS }).notNull(),
		name: text().notNull(),
		url: text(),
		category: text(),
		contactName: text(),
		contactEmail: text(),
		// Subscribers, members or followers, as reported by the target.
		audienceSize: integer(),
		status: text({ enum: GROWTH_PROSPECT_STATUSES }).notNull().default("new"),
		priority: text({ enum: ["low", "medium", "high"] })
			.notNull()
			.default("medium"),
		// Sequence steps already sent.
		sequenceStep: integer().notNull().default(0),
		lastContactedAt: timestamp(),
		nextFollowUpAt: timestamp(),
		repliedAt: timestamp(),
		wonAt: timestamp(),
		// Listing or sponsorship price in USD, when the target charges.
		cost: decimal(),
		ownerEmail: text(),
		notes: text(),
		// Enterprise CRM account this prospect was promoted to.
		crmAccountId: text(),
		// Stable key for playbook targets, so loading a playbook twice never
		// duplicates them.
		externalKey: text().unique(),
	},
	(table) => [
		index("growth_prospect_status_idx").on(table.channel, table.status),
		index("growth_prospect_follow_up_idx")
			.on(table.nextFollowUpAt)
			.where(sql`next_follow_up_at IS NOT NULL`),
		index("growth_prospect_campaign_id_idx").on(table.campaignId),
		// One prospect per contact email in a campaign, and among prospects
		// without one; rows without an email are never duplicates.
		uniqueIndex("growth_prospect_campaign_email_idx")
			.on(table.campaignId, table.contactEmail)
			.where(sql`campaign_id IS NOT NULL AND contact_email IS NOT NULL`),
		uniqueIndex("growth_prospect_unassigned_email_idx")
			.on(table.contactEmail)
			.where(sql`campaign_id IS NULL AND contact_email IS NOT NULL`),
	],
);

export const growthTouch = snakeCase.table(
	"growth_touch",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		prospectId: text()
			.notNull()
			.references(() => growthProspect.id, { onDelete: "cascade" }),
		kind: text({ enum: GROWTH_TOUCH_KINDS }).notNull(),
		// Sequence step number for sends (1-based).
		step: integer(),
		subject: text(),
		body: text(),
		authorEmail: text(),
		// Resend email id for sends delivered through Resend, so delivery
		// events (bounces, complaints) map back to the prospect.
		messageId: text(),
		// Svix id of the Resend webhook delivery that recorded this touch, so a
		// retried delivery is recorded once, `gmail-reply:<id>` for a reply
		// matched in a CRM mailbox, or `unconfirmed-send:<id>` for the note on a
		// growth_send row that got no clear answer.
		eventId: text(),
		// CRM mailbox and Gmail thread of a send or reply, so later replies in
		// that thread match the prospect.
		mailbox: text(),
		threadId: text(),
		// The prospect's address when a send or reply happened; the prospect's
		// own address may be edited later.
		contactEmail: text(),
	},
	(table) => [
		index("growth_touch_prospect_id_idx").on(table.prospectId, table.createdAt),
		index("growth_touch_created_at_idx").on(table.createdAt),
		uniqueIndex("growth_touch_message_id_idx")
			.on(table.messageId)
			.where(sql`message_id IS NOT NULL`),
		uniqueIndex("growth_touch_event_id_idx")
			.on(table.eventId)
			.where(sql`event_id IS NOT NULL`),
	],
);

export const GROWTH_SEND_MODES = [
	"live",
	"dry_run",
	"manual",
	"gmail",
] as const;
export type GrowthSendMode = (typeof GROWTH_SEND_MODES)[number];

// Every outreach email: "live" through Resend, "dry_run" recorded without
// mailing, "manual" sent by hand and logged, "gmail" sent to an existing CRM
// lead from a CRM mailbox. It outlives its prospect, so the
// daily send cap and send totals stay right after a prospect is deleted. A
// live row is written before Resend is called and holds a slot under the
// daily cap; messageId is set once the email is accepted, or an admin confirms
// an unclear send. createdAt is the
// first attempt; attemptedAt the latest, which the cap and totals count by.
export const growthSend = snakeCase.table(
	"growth_send",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		prospectId: text().references(() => growthProspect.id, {
			onDelete: "set null",
		}),
		campaignId: text().references(() => growthCampaign.id, {
			onDelete: "set null",
		}),
		attemptedAt: timestamp().notNull().defaultNow(),
		mode: text({ enum: GROWTH_SEND_MODES }).notNull(),
		step: integer(),
		// Resend idempotency key of a live send: one row per prospect step.
		idempotencyKey: text().unique(),
		messageId: text(),
	},
	(table) => [index("growth_send_attempted_at_idx").on(table.attemptedAt)],
);

export const providerListingRequest = snakeCase.table(
	"provider_listing_request",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerName: text().notNull(),
		email: text().notNull(),
		url: text().notNull(),
		termsUrl: text(),
		privacyUrl: text(),
		statusPageUrl: text(),
		country: text().notNull(),
		complianceSoc2Type2: boolean().notNull().default(false),
		complianceIso27001: boolean().notNull().default(false),
		complianceGdpr: boolean().notNull().default(false),
		dataRetentionDays: integer(),
		trainsOnData: boolean(),
		paymentStatus: text({
			enum: ["unpaid", "paid", "refunded"],
		})
			.notNull()
			.default("unpaid"),
		stripeCheckoutSessionId: text(),
		paidAt: timestamp(),
		honeypot: text(),
		clientTimestampMs: text(),
		ipAddress: text(),
		userAgent: text(),
		spamFilterStatus: text({
			enum: ["pending", "rejected", "delivered", "delivery_failed"],
		})
			.notNull()
			.default("pending"),
		rejectionReason: text(),
		archivedAt: timestamp(),
	},
	(table) => [
		index("provider_listing_request_created_at_idx").on(table.createdAt),
		index("provider_listing_request_email_idx").on(table.email),
		index("provider_listing_request_status_idx").on(table.spamFilterStatus),
		check(
			"provider_listing_request_payment_status_check",
			sql`${table.paymentStatus} IN ('unpaid', 'paid', 'refunded')`,
		),
	],
);

export const userOrganization = snakeCase.table(
	"user_organization",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		teamId: text().references(() => organizationTeam.id, {
			onDelete: "restrict",
		}),
		// "default" marks an assignment inherited from the org's default team;
		// like "sso" it is recomputed on sync, while "manual" assignments stick.
		teamAssignmentSource: text({
			enum: ["manual", "sso", "default"],
		})
			.notNull()
			.default("manual"),
		role: text({
			enum: ["owner", "admin", "project_admin", "developer"],
		})
			.notNull()
			.default("owner"),
		// "sso" marks a role raised by a group → role mapping; only those are
		// revoked on sync, while "manual" roles stick.
		roleAssignmentSource: text({
			enum: ["manual", "sso"],
		})
			.notNull()
			.default("manual"),
		// The manual role an "sso" role falls back to; null = developer.
		manualRole: text({
			enum: ["owner", "admin", "project_admin", "developer"],
		}),
		// Per-member budgets (config only; spend is read from existing per-key
		// sources — apiKey.usage and apiKeyHourlyStats.cost — so no counters here).
		// null = unlimited.
		maxApiKeys: integer(),
		usageLimit: decimal(),
		periodUsageLimit: decimal(),
		periodUsageDurationValue: integer(),
		periodUsageDurationUnit: text({
			enum: ["hour", "day", "week", "month"],
		}),
		// External identifier from the IdP for SCIM-provisioned members (Entra
		// `externalId` / Okta `id`). Lets SCIM reconcile users that match on
		// externalId rather than userName. null for non-SCIM memberships.
		scimExternalId: text(),
	},
	(table) => [
		index("user_organization_user_id_idx").on(table.userId),
		index("user_organization_organization_id_idx").on(table.organizationId),
		index("user_organization_team_id_idx").on(table.teamId),
		check(
			"user_organization_team_developer_check",
			sql`${table.teamId} IS NULL OR ${table.role} = 'developer'`,
		),
		index("user_organization_scim_external_id_idx").on(
			table.organizationId,
			table.scimExternalId,
		),
	],
);

// Email invitations to an organization for people who may not have an account
// yet. When a user with a matching email later signs up (email/password,
// social, SSO) or is provisioned via SCIM, pending invites are auto-accepted
// and turned into userOrganization memberships (see apps/api
// lib/team-invites.ts). Invites for existing users are never created — those
// are added as members directly.
export const organizationInvite = snakeCase.table(
	"organization_invite",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// Stored lowercased; matched case-insensitively against the signup email.
		email: text().notNull(),
		role: text({
			enum: ["owner", "admin", "project_admin", "developer"],
		})
			.notNull()
			.default("developer"),
		// Project grants applied at acceptance for "developer" invites. Projects
		// deleted before acceptance are skipped.
		projectIds: jsonb().$type<string[]>(),
		invitedBy: text().references(() => user.id, { onDelete: "set null" }),
		status: text({
			enum: ["pending", "accepted", "revoked"],
		})
			.notNull()
			.default("pending"),
		expiresAt: timestamp().notNull(),
		acceptedAt: timestamp(),
		acceptedByUserId: text().references(() => user.id, {
			onDelete: "set null",
		}),
	},
	(table) => [
		index("organization_invite_email_idx").on(table.email, table.status),
		index("organization_invite_organization_id_idx").on(
			table.organizationId,
			table.status,
		),
	],
);

// What an organization knows about an account besides its membership: the
// addresses it had and its last removal, which auto-join respects. There is no
// reference to the user, so that the row outlives a deleted account. Rows go
// when the organization is closed.
export const organizationMemberHistory = snakeCase.table(
	"organization_member_history",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text().notNull(),
		// `getMailboxHashes` of the account's address, of its earlier ones and of
		// the main addresses the directory (SCIM) sent for it.
		mailboxHashes: text().array().notNull(),
		// The main addresses the directory sent last.
		pushedMailboxHashes: text().array(),
		// `getExternalIdHashes` of the id the directory had for a removed member.
		externalIdHash: text(),
		// "directory" removals end when the directory activates the person.
		source: text({ enum: ["team", "directory"] }),
		removedAt: timestamp(),
		// Set once an invitation or the directory brought the person back.
		endedAt: timestamp(),
		// When the audit log last said that the person was not added.
		reportedAt: timestamp(),
	},
	(table) => [
		unique("organization_member_history_organization_id_user_id_unique").on(
			table.organizationId,
			table.userId,
		),
		index("organization_member_history_user_id_idx").on(table.userId),
	],
);

// Project-level access grants for project-scoped members. Owners/admins have
// implicit access to every project in their org (no rows here); "developer"
// members are limited to the projects granted via this table. Keyed on the
// membership so grants cascade-delete when a member is removed from the org.
export const userProject = snakeCase.table(
	"user_project",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userOrganizationId: text()
			.notNull()
			.references(() => userOrganization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
	},
	(table) => [
		uniqueIndex("user_project_membership_project_unique").on(
			table.userOrganizationId,
			table.projectId,
		),
		index("user_project_project_id_idx").on(table.projectId),
	],
);

export const project = snakeCase.table(
	"project",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		cachingEnabled: boolean().notNull().default(false),
		cacheDurationSeconds: integer().notNull().default(60),
		providerCacheAutoTtl: text({ enum: ["5m", "1h"] })
			.notNull()
			.default("5m"),
		// How provider-side prompt-cache markers are handled for this project.
		// "passthrough" exists because a single key often serves both a coding
		// agent that manages its own markers and traffic that must not pay the
		// cache-write premium; neither "auto" nor "off" can satisfy both.
		providerCacheControlMode: text({
			enum: ["auto", "passthrough", "off"],
		})
			.notNull()
			.default("auto"),
		mode: text({
			enum: ["api-keys", "credits", "hybrid"],
		})
			.notNull()
			.default("hybrid"),
		// Default smart-routing strategy applied when a request omits the
		// `routing` field. Named after the factor it optimizes; "auto" uses the
		// full weighted score.
		defaultRoutingStrategy: text({
			enum: ["auto", "price", "throughput", "latency"],
		})
			.notNull()
			.default("auto"),
		status: text({
			enum: ["active", "inactive", "deleted"],
		}).default("active"),
		// Payments SDK (embeddable end-user payments) is a preview feature that is
		// opt-in only: it can be granted per project directly in the database. When
		// false, the dashboard shows a read-only preview and the end-user settings
		// below cannot be enabled through the API.
		paymentsSdkEnabled: boolean().notNull().default(false),
		// Embeddable end-user SDK: gates whether this project may mint end-user
		// sessions / wallets at all.
		endUserEnabled: boolean().notNull().default(false),
		// Developer markup applied to end-user credit top-ups (e.g. "20" = +20%).
		// Baked into credited spend power at top-up time so the usage/debit path
		// stays raw-cost. Overridable per-wallet via wallet.markupPercentOverride.
		endUserMarkupPercent: decimal().notNull().default("0"),
		// Bonus credit multiplier applied to end-user top-ups (e.g. "50" = +50%, so
		// a $10 top-up credits $15). The extra credits are funded by debiting the
		// developer org's `credits` balance at top-up time (capped at the available
		// balance). Set to "0" to disable. Overridable per-wallet via
		// wallet.bonusPercentOverride.
		endUserTopUpBonusPercent: decimal().notNull().default("0"),
		// Browser origins allowed to call the gateway with this project's
		// ephemeral end-user session tokens (CORS allowlist).
		allowedOrigins: json().$type<string[]>(),
		// Shown on the end-user's receipt so the payment is recognisable as coming
		// from the developer's product. LLM Gateway remains merchant of record and
		// stays on the document. Null = fall back to the project name.
		endUserBrandName: text(),
		// Support address printed on the end-user receipt. Null = our own contact
		// address.
		endUserSupportEmail: text(),
		// Appended to our Stripe statement-descriptor prefix (LLMGTWY* <suffix>) on
		// end-user top-up charges. Capped at 13 characters: the 22-character total
		// Stripe allows minus "LLMGTWY* ". Normalized on write so the stored value
		// can never make paymentIntents.create fail.
		endUserStatementDescriptorSuffix: text(),
		// Per-project override of the organization's smart-routing configuration.
		// Null = inherit the organization default.
		smartRoutingConfig: json().$type<SmartRoutingConfig>(),
		// Shared coding-agent sessions (enterprise). Null = never configured,
		// which reads as disabled.
		sharedSessions: json().$type<SharedSessionsConfig>(),
		// Hard spend budget for the whole project, shaped like the API key
		// limits. Spend is read from the per-key aggregates (api_key.usage and
		// api_key_hourly_stats), so no usage counter lives on this row.
		usageLimit: decimal(),
		periodUsageLimit: decimal(),
		periodUsageDurationValue: integer(),
		periodUsageDurationUnit: text({
			enum: ["hour", "day", "week", "month"],
		}),
	},
	(table) => [index("project_organization_id_idx").on(table.organizationId)],
);

export const organizationTeamProject = snakeCase.table(
	"organization_team_project",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		teamId: text()
			.notNull()
			.references(() => organizationTeam.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
	},
	(table) => [
		uniqueIndex("organization_team_project_team_project_uidx").on(
			table.teamId,
			table.projectId,
		),
		index("organization_team_project_project_id_idx").on(table.projectId),
	],
);

// The developer's own end-users (the "customers" in the embeddable SDK). Scoped
// to one project; `externalId` is the developer's own user id in their system.
export const endCustomer = snakeCase.table(
	"end_customer",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		externalId: text().notNull(),
		email: text(),
		name: text(),
		// `test` end-customers belong to a developer's Stripe-sandbox (test-mode
		// secret key) and are fully segregated from `live` ones, so the same
		// externalId can have an independent test and live wallet.
		mode: text({ enum: ["live", "test"] })
			.notNull()
			.default("live"),
		// Each end-customer is the merchant-of-record customer for their own
		// top-ups (separate Stripe customer from the developer's org).
		stripeCustomerId: text().unique(),
		metadata: json().$type<Record<string, unknown>>(),
		status: text({
			enum: ["active", "blocked", "deleted"],
		})
			.notNull()
			.default("active"),
	},
	(table) => [
		uniqueIndex("end_customer_project_id_external_id_unique").on(
			table.projectId,
			table.externalId,
			table.mode,
		),
		index("end_customer_organization_id_idx").on(table.organizationId),
	],
);

// Per-end-customer credit wallet. Has its OWN balance column (not
// organization.credits) so refunds/ledgers are isolated per end-user. Balance
// holds real USD spend power (markup already applied at top-up), so the gateway
// debits raw provider cost with no per-request markup math. 1:1 with
// end_customer for v1.
export const wallet = snakeCase.table(
	"wallet",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		endCustomerId: text()
			.notNull()
			.unique()
			.references(() => endCustomer.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		// Denormalized for fast worker debit + developer settlement.
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// Denormalized from end_customer for fast gateway gating: `test` wallets are
		// funded by Stripe-sandbox top-ups, so the gateway only lets them spend on
		// free models and the top-up webhook never accrues real developer margin.
		mode: text({ enum: ["live", "test"] })
			.notNull()
			.default("live"),
		balance: decimal().notNull().default("0"),
		currency: text().notNull().default("USD"),
		// Optional per-wallet markup override; falls back to project.endUserMarkupPercent.
		markupPercentOverride: decimal(),
		// Optional per-wallet top-up bonus override; falls back to
		// project.endUserTopUpBonusPercent.
		bonusPercentOverride: decimal(),
		// Optional safety ceiling on a single session's spend.
		spendCapPerSession: decimal(),
		status: text({
			enum: ["active", "frozen"],
		})
			.notNull()
			.default("active"),
	},
	(table) => [
		index("wallet_organization_id_idx").on(table.organizationId),
		index("wallet_project_id_idx").on(table.projectId),
	],
);

export const endUserSession = snakeCase.table(
	"end_user_session",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		tokenHash: text().notNull().unique(),
		status: text({
			enum: ["active", "inactive", "deleted"],
		})
			.notNull()
			.default("active"),
		expiresAt: timestamp().notNull(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		endCustomerId: text()
			.notNull()
			.references(() => endCustomer.id, { onDelete: "cascade" }),
		walletId: text()
			.notNull()
			.references(() => wallet.id, { onDelete: "cascade" }),
		createdBy: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		scope: json().$type<{ models?: string[] }>(),
		usageLimit: decimal(),
		usage: decimal().notNull().default("0"),
		periodUsageLimit: decimal(),
		periodUsageDurationValue: integer(),
		periodUsageDurationUnit: text({
			enum: ["hour", "day", "week", "month"],
		}),
		currentPeriodUsage: decimal().notNull().default("0"),
		currentPeriodStartedAt: timestamp(),
	},
	(table) => [
		index("end_user_session_project_id_idx").on(table.projectId),
		index("end_user_session_wallet_id_idx").on(table.walletId),
		index("end_user_session_status_expires_at_idx").on(
			table.status,
			table.expiresAt,
		),
	],
);

// Append-only ledger for every wallet movement. `topup` rows carry the economic
// split (grossPaid = what the end-user paid Stripe, platformFee = llmgateway
// cut, developerMargin = markup accrued to the developer org, netCredited = what
// landed in wallet.balance). `usage_debit` rows link back to the gateway log via
// gatewayLogId (soft reference — log rows are retention-cleaned).
export const walletLedger = snakeCase.table(
	"wallet_ledger",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		walletId: text()
			.notNull()
			.references(() => wallet.id, { onDelete: "cascade" }),
		endCustomerId: text()
			.notNull()
			.references(() => endCustomer.id, { onDelete: "cascade" }),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		type: text({
			enum: [
				"topup",
				"bonus",
				"usage_debit",
				"refund",
				"adjustment",
				"reversal",
			],
		}).notNull(),
		// Signed amount in wallet currency (post-markup): +topup, -usage_debit.
		amount: decimal().notNull(),
		balanceAfter: decimal().notNull(),
		// Economic split (all in USD), populated on topup rows. A `reversal` row
		// with a stripeRefundId holds the positive share that refund returned.
		grossPaid: decimal(),
		platformFee: decimal(),
		developerMargin: decimal(),
		netCredited: decimal(),
		stripePaymentIntentId: text(),
		// The Stripe refund a `reversal` row books. Null on reversals written
		// before partial refunds were supported, which reversed the whole top-up.
		stripeRefundId: text(),
		// On a `reversal` row: the developer margin and the bonus this refund
		// actually took back (after clamping), so a refund that fails later can
		// return exactly those amounts. Null on reversals written before.
		marginClawback: decimal(),
		bonusClawback: decimal(),
		gatewayLogId: text(),
		description: text(),
	},
	(table) => [
		index("wallet_ledger_wallet_id_idx").on(table.walletId),
		index("wallet_ledger_organization_id_idx").on(table.organizationId),
		index("wallet_ledger_stripe_payment_intent_id_idx").on(
			table.stripePaymentIntentId,
		),
		// Idempotency guard: at most one topup row per PaymentIntent, so concurrent
		// webhook deliveries can't double-credit a wallet (enforced at the DB layer).
		uniqueIndex("wallet_ledger_topup_payment_intent_unique")
			.on(table.stripePaymentIntentId)
			.where(sql`${table.type} = 'topup'`),
		// Idempotency guard: at most one reversal row per Stripe refund, so
		// concurrent / re-delivered charge.refunded webhooks can't double-reverse a
		// wallet (debit twice + claw back margin twice), while each partial refund
		// of a top-up still books its own reversal.
		uniqueIndex("wallet_ledger_reversal_refund_unique")
			.on(table.stripeRefundId)
			.where(sql`${table.type} = 'reversal'`),
		// Reversals without a refund id (written by the release before per-refund
		// booking) stay unique per PaymentIntent, so that release can't
		// double-reverse while it still serves webhooks during a rollout.
		uniqueIndex("wallet_ledger_reversal_legacy_payment_intent_unique")
			.on(table.stripePaymentIntentId)
			.where(
				sql`${table.type} = 'reversal' AND ${table.stripeRefundId} IS NULL`,
			),
	],
);

// LLM SDK: a developer's registered webhook endpoint. LLM Gateway POSTs
// signed events (wallet.credited, wallet.low_balance, …) here so the developer's
// backend can react. The signing secret is shown once at creation.
export const webhookEndpoint = snakeCase.table(
	"webhook_endpoint",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		url: text().notNull(),
		/** HMAC signing secret (`whsec_…`). */
		secret: text().notNull(),
		/** Subscribed event types; null = all events. */
		enabledEvents: json().$type<string[]>(),
		status: text({ enum: ["active", "disabled"] })
			.notNull()
			.default("active"),
	},
	(table) => [
		index("webhook_endpoint_project_id_idx").on(table.projectId),
		index("webhook_endpoint_organization_id_idx").on(table.organizationId),
	],
);

// One queued delivery of an event to one endpoint, retried with backoff.
export const platformWebhookDelivery = snakeCase.table(
	"platform_webhook_delivery",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		webhookEndpointId: text()
			.notNull()
			.references(() => webhookEndpoint.id, { onDelete: "cascade" }),
		eventId: text().notNull(),
		eventType: text().notNull(),
		payload: jsonb().$type<Record<string, unknown>>().notNull(),
		status: text({ enum: ["pending", "delivered", "failed"] })
			.notNull()
			.default("pending"),
		attempts: integer().notNull().default(0),
		nextAttemptAt: timestamp().notNull().defaultNow(),
		lastAttemptAt: timestamp(),
		responseStatus: integer(),
		lastError: text(),
	},
	(table) => [
		// Delivery worker poll: WHERE status = 'pending' AND next_attempt_at <= now().
		index("platform_webhook_delivery_status_next_attempt_idx")
			.on(table.status, table.nextAttemptAt)
			.where(sql`status = 'pending'`),
		index("platform_webhook_delivery_endpoint_id_idx").on(
			table.webhookEndpointId,
		),
	],
);

export const apiKey = snakeCase.table(
	"api_key",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		tokenHash: text().unique(),
		tokenMasked: text().notNull(),
		description: text().notNull(),
		status: text({
			enum: ["active", "inactive", "deleted"],
		}).default("active"),
		// Lowest role that may reactivate an inactive key, set when an
		// organization owner/admin (or master key) or a project admin deactivates
		// it. Null when the creator, the expiry worker or a legacy write did.
		deactivatedByRole: text({ enum: ["admin", "project_admin"] }),
		// Discriminates normal developer keys from embeddable-SDK principals.
		// `platform_secret` is a long-lived secret on a hidden per-org project.
		// `platform_publishable` is an intentionally public browser identifier and
		// remains retrievable. `end_user_customer` is a hidden per-customer aggregate
		// key used as the stable log/api-key stats principal for browser sessions.
		keyType: text({
			enum: [
				"user",
				"platform_secret",
				"platform_publishable",
				"end_user_customer",
			],
		})
			.notNull()
			.default("user"),
		// Separates user-managed keys from automatically managed playground keys.
		kind: text({ enum: ["regular", "playground"] })
			.notNull()
			.default("regular"),
		// Browser-session wallet binding now lives on end_user_session.wallet_id.
		endCustomerWalletId: text().references(() => wallet.id, {
			onDelete: "cascade",
		}),
		// Platform keys may be long-lived; browser-session expiry now lives on
		// end_user_session.expires_at.
		expiresAt: timestamp(),
		providerCompliancePolicy: json().$type<ProviderCompliancePolicy>(),
		usageLimit: decimal(),
		usage: decimal().notNull().default("0"),
		periodUsageLimit: decimal(),
		periodUsageDurationValue: integer(),
		periodUsageDurationUnit: text({
			enum: ["hour", "day", "week", "month"],
		}),
		currentPeriodUsage: decimal().notNull().default("0"),
		currentPeriodStartedAt: timestamp(),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		createdBy: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("api_key_project_id_idx").on(table.projectId),
		index("api_key_created_by_idx").on(table.createdBy),
		index("api_key_key_type_expires_at_idx").on(table.keyType, table.expiresAt),
		uniqueIndex("api_key_end_user_customer_wallet_unique")
			.on(table.endCustomerWalletId)
			.where(
				sql`${table.keyType} = 'end_user_customer' AND ${table.status} = 'active'`,
			),
		check(
			"api_key_token_hash_required",
			sql`${table.keyType} = 'platform_publishable' OR ${table.tokenHash} IS NOT NULL`,
		),
	],
);

export const IAM_RULE_TYPES = [
	"allow_models",
	"deny_models",
	"allow_pricing",
	"deny_pricing",
	"allow_providers",
	"deny_providers",
	"allow_ip_cidrs",
	"deny_ip_cidrs",
] as const;

export type IamRuleType = (typeof IAM_RULE_TYPES)[number];

export interface IamRuleValue {
	models?: string[];
	providers?: string[];
	pricingType?: "free" | "paid";
	maxInputPrice?: number;
	maxOutputPrice?: number;
	ipCidrs?: string[];
}

export const apiKeyIamRule = snakeCase.table(
	"api_key_iam_rule",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		apiKeyId: text()
			.notNull()
			.references(() => apiKey.id, { onDelete: "cascade" }),
		ruleType: text({ enum: IAM_RULE_TYPES }).notNull(),
		ruleValue: json().$type<IamRuleValue>().notNull(),
		status: text({
			enum: ["active", "inactive"],
		})
			.notNull()
			.default("active"),
	},
	(table) => [
		index("api_key_iam_rule_api_key_id_idx").on(table.apiKeyId),
		index("api_key_iam_rule_rule_type_idx").on(table.ruleType),
		index("api_key_iam_rule_api_key_id_status_idx").on(
			table.apiKeyId,
			table.status,
		),
	],
);

// Member-level IAM ceiling: rules set by org owners/admins on a member. A
// member's API-key rules can only further restrict within these, never expand.
export const userIamRule = snakeCase.table(
	"user_iam_rule",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userOrganizationId: text()
			.notNull()
			.references(() => userOrganization.id, { onDelete: "cascade" }),
		ruleType: text({ enum: IAM_RULE_TYPES }).notNull(),
		ruleValue: json().$type<IamRuleValue>().notNull(),
		status: text({
			enum: ["active", "inactive"],
		})
			.notNull()
			.default("active"),
	},
	(table) => [
		index("user_iam_rule_user_organization_id_idx").on(
			table.userOrganizationId,
		),
		index("user_iam_rule_user_organization_id_status_idx").on(
			table.userOrganizationId,
			table.status,
		),
	],
);

export const organizationTeamIamRule = snakeCase.table(
	"organization_team_iam_rule",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		teamId: text()
			.notNull()
			.references(() => organizationTeam.id, { onDelete: "cascade" }),
		ruleType: text({ enum: IAM_RULE_TYPES }).notNull(),
		ruleValue: json().$type<IamRuleValue>().notNull(),
		status: text({ enum: ["active", "inactive"] })
			.notNull()
			.default("active"),
	},
	(table) => [
		index("organization_team_iam_rule_team_id_idx").on(table.teamId),
		index("organization_team_iam_rule_team_id_status_idx").on(
			table.teamId,
			table.status,
		),
	],
);

export const masterKey = snakeCase.table(
	"master_key",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		tokenHash: text().notNull().unique(),
		maskedToken: text().notNull(),
		description: text().notNull(),
		status: text({
			enum: ["active", "inactive", "deleted"],
		}).default("active"),
		lastUsedAt: timestamp(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		createdBy: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("master_key_organization_id_idx").on(table.organizationId),
		index("master_key_created_by_idx").on(table.createdBy),
	],
);

/** One model's caps on a provider key; a NULL or missing window is uncapped. */
export interface ProviderKeyModelRateLimit {
	maxRpm?: number | null;
	maxRpd?: number | null;
	maxTpm?: number | null;
	maxTpd?: number | null;
}

/** Per-model provider key caps, keyed by canonical model id. */
export type ProviderKeyModelRateLimits = Record<
	string,
	ProviderKeyModelRateLimit
>;

export interface ProviderKeyOptions {
	aws_bedrock_region_prefix?: "us." | "global." | "eu." | "apac.";
	aws_bedrock_region?:
		| "global"
		| "us"
		| "eu"
		| "apac"
		| "au"
		| "jp"
		| "us-east-1"
		| "us-east-2"
		| "us-west-2"
		| "eu-central-1"
		| "eu-north-1"
		| "eu-west-1"
		| "eu-west-2"
		| "eu-west-3"
		| "ap-northeast-1"
		| "ap-northeast-2"
		| "ap-southeast-1"
		| "ap-southeast-2";
	azure_resource?: string;
	azure_api_version?: string;
	azure_deployment_type?: "openai" | "ai-foundry";
	azure_validation_model?: string;
	azure_deployment_name?: string;
	azure_anthropic_resource?: string;
	alibaba_region?:
		| "singapore"
		| "eu-frankfurt"
		| "us-virginia"
		| "cn-beijing"
		| "cn-hongkong"
		| "ap-tokyo";
	/**
	 * Model Studio workspace id, required for regions served only by the
	 * workspace-dedicated `{WorkspaceId}.<region>.maas.aliyuncs.com` host
	 * (Frankfurt, Hong Kong, Tokyo). Ignored by regions that have a shared
	 * DashScope domain.
	 */
	alibaba_workspace_id?: string;
	aws_mantle_region?:
		| "us-east-1"
		| "us-east-2"
		| "us-west-2"
		| "eu-north-1"
		| "eu-central-1"
		| "eu-west-1"
		| "eu-west-2"
		| "ap-northeast-1";
	google_vertex_project_id?: string;
	google_vertex_token_type?: "api-key" | "oauth";
	google_vertex_region?: string;
	vertex_openai_project_id?: string;
	vertex_openai_region?: "global";
	vertex_anthropic_region?: string;
	cloudflare_account_id?: string;
	/**
	 * Managed (platform-owned) credential settings, keyed by the logical env
	 * keys a provider declares in its catalogue `env` block (`baseUrl`,
	 * `region`, `project`, `tokenType`, `resource`, `apiVersion`, …). Populated
	 * from `provider_key.config` for managed credentials and consulted before
	 * the corresponding `LLM_*` environment variable, so a managed credential
	 * fully describes itself without any env var being set.
	 *
	 * Never set on organization-owned (BYOK) keys.
	 */
	env_config?: Record<string, string>;
}

/**
 * Variant a managed provider credential applies to, mirroring the `__ENTERPRISE`
 * / `__PLANS` env-var suffixes: `default` credentials serve regular PAYG orgs,
 * `enterprise` serves enterprise-plan orgs, and `plans` serves DevPass/Chat
 * plan orgs. A variant with no credential of its own falls back to `default`.
 */
export type ProviderKeyVariant = "default" | "enterprise" | "plans";

/**
 * What a managed credential may serve: "customer" is every request a customer
 * sends, "internal" the calls the gateway makes itself (content filter,
 * request classifier, gateway web search), "all" is both.
 */
export type ProviderKeyTrafficScope = "all" | "customer" | "internal";

/**
 * Org-supplied compliance posture for a custom provider key. LLMGateway does
 * not verify these claims — they are the organization's own attestation about
 * infrastructure it operates, evaluated against its provider compliance
 * policy. Null (the default) keeps the fail-closed behaviour (blocked under
 * any enabled policy). attestedAt / attestedByUserId are written server-side
 * only.
 */
export interface ProviderKeyComplianceAttestation extends ProviderComplianceAttestation {
	attestedAt?: string;
	attestedByUserId?: string;
}

export const providerKey = snakeCase.table(
	"provider_key",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		tokenCiphertext: text().notNull(),
		tokenMasked: text().notNull(),
		// HMAC-SHA256 fingerprint of the plaintext token, computed at write time
		// with the same helper the gateway uses for `log.usedApiKeyHash`. Lets an
		// operator tie a credential to the requests it served without the
		// plaintext ever being readable back: the admin dashboard shows this and
		// the mask, and never decrypts.
		tokenHash: text().notNull(),
		provider: text().notNull(),
		name: text(), // Optional name for custom providers (lowercase a-z with single hyphens)
		// Organization-owned label shown alongside this key in routing and log
		// details. Kept separate from `comment`, which is operator-only metadata
		// for platform-managed credentials.
		description: text(),
		baseUrl: text(), // Optional base URL for custom providers
		options: jsonb().$type<ProviderKeyOptions>(),
		// When true (custom providers only), requests through this key are
		// restricted to models defined in its custom model catalog.
		customModelsOnly: boolean().notNull().default(false),
		// When true (custom providers only), caller-supplied Anthropic-style
		// `cache_control` markers are forwarded upstream instead of stripped.
		forwardCacheControl: boolean().notNull().default(false),
		// Managed only: when false, the organization's safety identifier is not
		// sent upstream on requests this credential serves. Ignored for BYOK keys.
		forwardSafetyIdentifier: boolean().notNull().default(true),
		// Custom providers only. See ProviderKeyComplianceAttestation.
		complianceAttestation: jsonb().$type<ProviderKeyComplianceAttestation>(),
		// "pending_deletion" is a deleted key inside its teardown grace period:
		// out of every list and routing decision, but still eligible to serve a
		// conversation pinned to it by provider-bound reasoning. The worker
		// flips it to "deleted" once the grace period has passed.
		status: text({
			enum: ["active", "inactive", "pending_deletion", "deleted"],
		}).default("active"),
		// When the key was moved to "pending_deletion"; starts the grace period.
		deletionRequestedAt: timestamp(),
		// When true this is a platform-managed credential used to serve
		// credits-mode traffic (the DB-backed replacement for the `LLM_*` env
		// vars) instead of an organization-owned BYOK key. Managed rows have a
		// NULL organizationId; BYOK rows always have one.
		managed: boolean().notNull().default(false),
		// Free-form note shown in the admin dashboard, e.g. which account or
		// quota pool a managed credential belongs to. Providers routinely have
		// several credentials and the token itself is masked, so this is the
		// only way to tell them apart.
		comment: text(),
		// Managed only: while true, requests this credential served count toward
		// neither the failing-credential notices nor the model error-rate alerts,
		// whenever they were made. Only the alert checks read it.
		excludeFromErrorAlerts: boolean().notNull().default(false),
		// Managed only: filed by an Airside carrier itself rather than added by
		// an admin. Carrier keys bill the carrier's own upstream account.
		carrierSubmitted: boolean().notNull().default(false),
		// Managed-credential settings keyed by the provider's logical env keys
		// (see ProviderKeyOptions.env_config). Mirrors everything the provider's
		// `LLM_*` vars would carry apart from the API key itself, which lives in
		// the encrypted token columns.
		config: jsonb().$type<Record<string, string>>(),
		// Which organizations a managed credential serves, mirroring the
		// `__ENTERPRISE` / `__PLANS` env-var suffixes. Always "default" for BYOK.
		variant: text({ enum: ["default", "enterprise", "plans"] })
			.notNull()
			.default("default"),
		// Managed only: organizations this credential is dedicated to. An
		// organization with an active dedicated credential for the provider uses
		// only those for its credits-mode traffic, and a dedicated credential
		// never serves any other organization. NULL = shared fleet.
		dedicatedOrganizationIds: text().array(),
		// Managed only: the organization kinds this credential serves, exactly.
		// It counts as each listed kind's own credential and never serves the
		// others, not even as the `default` fallback; `variant` then only holds
		// the first listed kind. NULL for a dedicated or internal-only credential
		// and for one stored before lists that the `provider_key_kinds` migration
		// could not convert: there `variant` and its fallback decide.
		audience: text({ enum: ["default", "enterprise", "plans"] }).array(),
		// Dedicated only: when true, its organizations still fall back to the
		// shared fleet (shared managed credentials, else the `LLM_*` env vars)
		// for requests no dedicated credential can serve — down, capped, or a
		// model it does not cover. Dedicated credentials are always tried first.
		// False locks the organizations to their dedicated credentials, and any
		// one locked dedicated credential locks the provider for them.
		dedicatedFallback: boolean().notNull().default(false),
		// Managed only: see ProviderKeyTrafficScope. An "internal" credential
		// never serves customers, nor counts as a managed credential for them.
		trafficScope: text({ enum: ["all", "customer", "internal"] })
			.notNull()
			.default("all"),
		// Region a managed credential is scoped to, mirroring the
		// `{ENV_VAR}__{REGION}` overrides. NULL means it serves every region the
		// provider's credential covers.
		region: text(),
		// Optional USD spend cap. When cumulative attributed upstream spend
		// (`usage`) reaches this, the billing worker flips status to "inactive"
		// so the key drops out of rotation — a security fuse against a leaked or
		// runaway key. Enforcement is lagged by one worker batch by design.
		usageLimit: decimal(),
		// Cumulative upstream provider cost (log.cost) attributed to this key by
		// the billing worker. Lifetime counter; never reset automatically.
		usage: decimal().notNull().default("0"),
		// Canonical LLM Gateway model ids this credential may serve, for accounts
		// that only have a subset of the provider's catalogue enabled upstream.
		// Routing and credential selection skip the key for any model not listed,
		// instead of picking it and failing upstream. NULL (or empty) means the
		// key serves every model of its provider.
		allowedModels: text().array(),
		// Models an admin removed from `allowedModels`. The daily model sync
		// skips them, so a deliberate exclusion is not re-enabled just because
		// the account can still serve the model.
		modelSyncExcluded: text().array(),
		// When false the daily model sync leaves this key's `allowedModels`
		// alone, so new models are only ever enabled by hand.
		modelSyncEnabled: boolean().notNull().default(true),
		// Optional request and token (prompt + completion) caps for this one
		// credential, mirroring the upstream account's quota. A key at any cap
		// drops out of rotation until its window frees up. NULL = uncapped.
		maxRpm: integer(),
		maxRpd: integer(),
		maxTpm: integer(),
		maxTpd: integer(),
		// How the caps above treat a key at its cap, with `rate_limit.mode`
		// semantics: "soft" keeps a session already pinned to the provider on
		// the key, "lax" also serves explicitly requested providers.
		rateLimitMode: text({ enum: ["strict", "soft", "lax"] })
			.notNull()
			.default("strict"),
		// Per-model caps on top of the key-wide ones above, keyed by canonical
		// model id (as in `allowedModels`), for accounts whose upstream quota is
		// per deployment or model. The key drops out of rotation for that model
		// only. Same `rateLimitMode`. NULL = none.
		modelRateLimits: jsonb().$type<ProviderKeyModelRateLimits>(),
		// Explicit position among a provider's keys, lowest first. The gateway
		// treats the first key as primary and only falls back when one is
		// unhealthy, so this is how an operator promotes a key.
		//
		// NULL means "no explicit position". Postgres sorts ASC as NULLS LAST, so
		// unpositioned keys fall through to the createdAt/id tiebreak that ordered
		// every key before reordering existed, and a key added after a reorder
		// lands at the end rather than jumping the queue. Deliberately has no
		// default: `default(0)` would tie a new key with position 0 and slot it
		// second.
		sortOrder: integer(),
		selectionStrategy: text({ enum: ["ordered", "round_robin"] })
			.notNull()
			.default("ordered"),
		organizationId: text().references(() => organization.id, {
			onDelete: "cascade",
		}),
	},
	(table) => [
		// Uniqueness applies only to live rows so a soft-deleted provider's name
		// can be reused (create and rename both soft-delete via status).
		uniqueIndex("provider_key_organization_id_name_unique")
			.on(table.organizationId, table.name)
			.where(sql`status <> 'deleted'`),
		index("provider_key_organization_id_idx").on(table.organizationId),
		index("provider_key_sort_order_idx").on(
			table.organizationId,
			table.provider,
			table.sortOrder,
		),
		index("provider_key_managed_provider_idx").on(
			table.managed,
			table.provider,
		),
		// Managed credentials are platform-owned and never belong to an org;
		// every other row must be org-scoped.
		check(
			"provider_key_managed_org_scope",
			sql`(${table.managed} = true AND ${table.organizationId} IS NULL) OR (${table.managed} = false AND ${table.organizationId} IS NOT NULL)`,
		),
		check(
			"provider_key_attestation_custom_only",
			sql`${table.complianceAttestation} IS NULL OR ${table.provider} = 'custom'`,
		),
	],
);

// Per-provider-key catalog of custom models. Enterprise orgs define these to
// attribute cost and enforce context/output limits for custom-provider
// requests. All pricing/limit/capability fields are optional; prices are stored
// as text to preserve the catalog's exponent-string format (e.g. "3.0e-6").
export const customModel = snakeCase.table(
	"custom_model",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerKeyId: text()
			.notNull()
			.references(() => providerKey.id, { onDelete: "cascade" }),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// The model id used after the provider prefix (e.g. "gpt-5.5").
		modelName: text().notNull(),
		displayName: text(),
		contextSize: integer(),
		maxOutput: integer(),
		inputPrice: text(),
		outputPrice: text(),
		cachedInputPrice: text(),
		cacheReadInputPrice: text(),
		cacheWriteInputPrice: text(),
		cacheWriteInputPrice1h: text(),
		requestPrice: text(),
		webSearchPrice: text(),
		// Custom models are text-output only. Multi-modal *input* (image/audio)
		// is still supported and priced via the input fields above; output
		// generation pricing (image/video/audio out) is intentionally omitted
		// because it is too provider-specific to bill generically.
		imageInputPrice: text(),
		audioInputPrice: text(),
		streaming: text({ enum: ["true", "false", "only"] }),
		vision: boolean(),
		tools: boolean(),
		reasoning: boolean(),
		jsonOutput: boolean(),
		audio: boolean(),
		supportedParameters: jsonb().$type<string[]>(),
		status: text({
			enum: ["active", "inactive", "deleted"],
		})
			.notNull()
			.default("active"),
	},
	(table) => [
		// Uniqueness applies only to live rows so a soft-deleted model name can be
		// recreated (the route soft-deletes by setting status = "deleted").
		uniqueIndex("custom_model_provider_key_id_model_name_unique")
			.on(table.providerKeyId, table.modelName)
			.where(sql`status <> 'deleted'`),
		index("custom_model_provider_key_id_idx").on(table.providerKeyId),
		index("custom_model_organization_id_idx").on(table.organizationId),
	],
);

/**
 * The gateway API surface a request came in through. `/v1/messages` and
 * `/v1/responses` re-dispatch internally through `/v1/chat/completions`, so the
 * origin is carried across that hop rather than inferred from the route.
 */
export const API_ORIGINS = [
	"chat-completions",
	"messages",
	"responses",
	"ai-sdk",
	"embeddings",
	"images",
	"videos",
	"moderations",
	"ocr",
	"speech",
	"transcriptions",
	"rerank",
	"systemone",
	"decisions",
	"search",
	"realtime",
] as const;

export type ApiOrigin = (typeof API_ORIGINS)[number];

export const LOG_ERROR_CATEGORIES = [
	"account_review",
	"account_disabled",
	"authentication",
	"permission",
	"billing",
	"rate_limit",
	"concurrency_limit",
	"validation",
	"guardrail",
	"upstream",
	"gateway",
] as const;

export type LogErrorCategory = (typeof LOG_ERROR_CATEGORIES)[number];

export interface RoutingMetadataBase {
	availableProviders?: string[];
	selectedProvider?: string;
	selectionReason?: string;
	usedApiKeyHash?: string;
	// Whose credential served the request: the organization's own provider
	// key (`byok`) or an LLM Gateway platform credential (`platform`).
	// Always agrees with the row's billing mode (`usedMode`).
	usedCredentialSource?: "byok" | "platform";
	// The organization's own key that served the request, named as its
	// owner sees it. Only set for "byok" — a platform-managed credential
	// is never described to a tenant.
	usedProviderKeyId?: string;
	usedProviderKeyLabel?: string;
	// The organization's own keys that were candidates for the used
	// provider, in selection order. BYOK rows only.
	eligibleProviderKeys?: Array<{ id: string; label?: string }>;
	providerScores?: Array<{
		providerId: string;
		region?: string;
		score: number;
		meetsPerformanceTargets?: boolean;
		uptime?: number;
		latency?: number;
		throughput?: number;
		price?: number;
		priority?: number;
		cacheSupported?: boolean;
		failed?: boolean;
		status_code?: number;
		error_type?: string;
		rate_limited?: boolean;
		contentFilterProvider?: boolean;
		excludedByContentFilter?: boolean;
	}>;
	originalProvider?: string;
	originalProviderUptime?: number;
	originalProviderRateLimited?: boolean;
	noFallback?: boolean;
	xNoFallbackHeaderSet?: boolean;
	contentFilterMatched?: boolean;
	contentFilterRerouted?: boolean;
	contentFilterExcludedProviders?: string[];
	routing?: Array<{
		provider: string;
		model: string;
		region?: string;
		status_code: number;
		error_type: string;
		succeeded: boolean;
		apiKeyHash?: string;
		// Per attempt: a hybrid-mode request can start on the org's own key
		// and fall back to the platform credential, so ownership differs
		// between entries in this array.
		credentialSource?: "byok" | "platform";
		providerKeyId?: string;
		providerKeyLabel?: string;
		logId?: string;
	}>;
}

export const log = snakeCase.table(
	"log",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		requestId: text().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text().notNull(),
		projectId: text().notNull(),
		apiKeyId: text().notNull(),
		// The provider_key row (BYOK or managed) whose token actually served the
		// request; the billing worker accumulates per-key spend off this. NULL
		// when an env-var credential served it, and on error paths that never
		// resolved a credential. Attribution only — billing mode is carried by
		// usedMode, never derived from this.
		providerKeyId: text(),
		// Set when the request was authenticated with an end-user session. apiKeyId
		// points to the stable end-customer aggregate key; this points to the
		// actual short-lived browser session.
		endUserSessionId: text(),
		// Set when the request was authenticated with an end-user session: the
		// worker debits this wallet instead of organization.credits, and
		// per-end-user usage history keys off these.
		endCustomerWalletId: text(),
		endCustomerId: text(),
		duration: integer().notNull(),
		timeToFirstToken: integer(),
		timeToFirstReasoningToken: integer(),
		requestedModel: text().notNull(),
		requestedProvider: text(),
		usedModel: text().notNull(),
		usedModelMapping: text(),
		usedProvider: text().notNull(),
		responseSize: integer().notNull(),
		content: text(),
		reasoningContent: text(),
		tools: json().$type<z.infer<typeof tools>>(),
		toolChoice: json().$type<z.infer<typeof toolChoice>>(),
		toolResults: json().$type<z.infer<typeof toolResults>>(),
		finishReason: text(),
		unifiedFinishReason: text(),
		promptTokens: decimal(),
		completionTokens: decimal(),
		totalTokens: decimal(),
		reasoningTokens: decimal(),
		cachedTokens: decimal(),
		cacheWriteTokens: decimal(),
		cacheWrite5mTokens: decimal(),
		cacheWrite1hTokens: decimal(),
		messages: json(),
		temperature: real(),
		maxTokens: integer(),
		topP: real(),
		frequencyPenalty: real(),
		presencePenalty: real(),
		reasoningEffort: text(),
		reasoningMaxTokens: integer(),
		effort: text(),
		responseFormat: json(),
		hasError: boolean().default(false),
		errorCategory: text().$type<LogErrorCategory>(),
		errorDetails: json().$type<z.infer<typeof errorDetails>>(),
		// Raw upstream error for stealth providers, whose public-facing
		// errorDetails are redacted to hide the underlying platform. Internal
		// only: must never be exposed through public API routes or the UI.
		internalErrorDetails: json().$type<z.infer<typeof errorDetails>>(),
		cost: real(),
		inputCost: real(),
		outputCost: real(),
		cachedInputCost: real(),
		cacheWriteInputCost: real(),
		requestCost: real(),
		webSearchCost: real(),
		// Who ran the request's web search: a gateway engine
		// (GATEWAY_WEB_SEARCH_ENGINES) for an upstream without native search, or
		// the provider that ran it natively. Null when no search was billed.
		webSearchEngine: text(),
		// Whether the gateway or the upstream ran the search. Null when no
		// search was billed, and on rows from before gateway-run search (native).
		webSearchType: text({ enum: ["native", "gateway"] }),
		webSearchCount: integer(),
		contentFilterCost: real(),
		imageInputTokens: decimal(),
		imageOutputTokens: decimal(),
		imageInputCost: real(),
		imageOutputCost: real(),
		audioInputTokens: decimal(),
		audioInputCost: real(),
		videoOutputCost: real(),
		videoDownloadCount: integer().notNull().default(0),
		lastVideoDownloadedAt: timestamp(),
		estimatedCost: boolean().default(false),
		discount: real(),
		// Routed requests (auto / smart / dynamic/*) only: the priciest model the
		// router could have picked, priced on this request's token counts. Never
		// below `cost`; null for every other request.
		routingBaselineModel: text(),
		routingBaselineCost: real(),
		// Snapshot of the used provider's Airside routing settings
		// (`provider_routing_settings`) at request time, as fractions. Null when
		// the provider has no settings row. Stamped so margin revenue can be
		// reconstructed historically even after the carrier changes its settings;
		// the hourly aggregators roll credits-mode, non-cached requests into
		// `providerMarginAmount`.
		providerMarginPercent: real(),
		providerDiscountPercent: real(),
		pricingTier: text(),
		// Time-based pricing period the request was billed at ("peak" /
		// "off_peak"). Null when the mapping has no peak pricing.
		pricingPeriod: text(),
		// The processing tier the gateway requested upstream (e.g. "flex" /
		// "priority"), which is also the tier that narrows routing to tier-capable
		// mappings. Null when the request ran on the standard tier. This is NOT
		// necessarily what the client typed: a dev-plan org's configured default
		// tier is recorded here too, and only
		// `routingMetadata.serviceTierSource` distinguishes the two — which is why
		// the service-tier coverage counters read both.
		requestedServiceTier: text(),
		// The processing tier the provider actually served (e.g. "flex" /
		// "priority"), resolved from the upstream response. Null for the standard
		// tier or providers without tiers. Billed token costs reflect this tier.
		usedServiceTier: text(),
		canceled: boolean().default(false),
		streamed: boolean().default(false),
		cached: boolean().default(false),
		mode: text({
			enum: ["api-keys", "credits", "hybrid"],
		}).notNull(),
		usedMode: text({
			enum: ["api-keys", "credits"],
		}).notNull(),
		// Null on rows written before this column existed.
		apiOrigin: text({ enum: API_ORIGINS }),
		source: text(),
		sessionId: text(),
		// The managed prompt that was expanded into this request, so versions can
		// be compared. `promptLabel` is the label the request followed; null when
		// it pinned a version.
		promptId: text(),
		promptVersion: integer(),
		promptLabel: text(),
		customHeaders: json().$type<{ [key: string]: string }>(),
		routingMetadata: json().$type<
			RoutingMetadataBase & {
				providerTimingUnavailable?: boolean;
				filteredProviders?: Array<{
					providerId: string;
					reasons: string[];
					// Stable RoutingExclusionReason codes for the same exclusions, used as
					// the aggregation key for routing_exclusion_hourly. Absent on rows
					// written before codes existed.
					codes?: string[];
				}>;
				// Where the requested service tier came from: the request body, or a
				// dev-plan (DevPass) org's configured default tier. Only set when a
				// premium tier was in play.
				serviceTierSource?: "request" | "coding-plan-default";
				strippedParameters?: string[];
				// Some of the conversation's OpenAI-format encrypted reasoning was
				// left out: a retry moved to a credential that could not verify it,
				// or the request replayed reasoning from another credential.
				encryptedReasoningDropped?: boolean;
				// Set when the request was resolved through a named dynamic route.
				dynamicRoute?: {
					name: string;
					version: number;
					// Node ids traversed during graph evaluation.
					path: string[];
					// Verdict the route's classifier nodes branched on. Absent when the
					// graph has none, or when no verdict was obtained and those nodes
					// took their `else` branch.
					classifier?: {
						kind: "jev";
						difficulty?: "low" | "medium" | "high";
						difficultyScore?: number;
						task?: string;
						outputType?: string;
					};
				};
				// How an "auto" request resolved to a concrete model when the
				// organization configured smart routing. Absent for the built-in
				// default candidate set.
				smartRouting?: {
					classifier: "none" | "jev";
					rubricVersion?: number;
					eligibleModels: string[];
					candidateModels: string[];
					difficulty?: "low" | "medium" | "high";
					difficultyScore?: number;
					difficultyProbabilities?: Partial<
						Record<"low" | "medium" | "high", number>
					>;
					task?: string;
					outputType?: string;
					bestModel?: string;
					bestModelConfidence?: number;
					// The classifier's top candidates by probability, highest first.
					bestModelProbabilities?: Record<string, number>;
					band?: "low" | "medium" | "high";
					selectedModel: string;
					classifierLatencyMs?: number;
					// USD billed for the classifier call this request made, on its own
					// log row. Absent when it made none.
					classifierCost?: number;
					classifierFailed: boolean;
					// Why a configured classifier was not consulted at all.
					classifierSkipped?:
						"single-candidate" | "compliance" | "no-credential" | "no-credits";
					// True when the configured fallback model served a verdict-less request.
					usedFallback?: boolean;
					// True when the verdict served came from another turn of the same
					// sticky session rather than from this request.
					classifierReused?: boolean;
					trigger?:
						"initial" | "reused" | "mid-turn" | "cache-expired" | "scan";
					effort?: "low" | "medium" | "high";
					effortSource?: "classifier" | "caller";
					workChange?: "same" | "easier" | "harder" | "different" | "unclear";
					keptReason?: string;
					// Present on the request where the model or effort changed.
					switch?: {
						fromModel: string;
						toModel: string;
						fromEffort?: "low" | "medium" | "high";
						toEffort?: "low" | "medium" | "high";
						direction?: "upgrade" | "downgrade" | "lateral";
						reason: string;
						estimatedStayUsd?: number;
						estimatedSwitchUsd?: number;
					};
				};
			}
		>(),
		processedAt: timestamp(),
		rawRequest: jsonb(),
		rawResponse: jsonb(),
		upstreamRequest: jsonb(),
		upstreamResponse: jsonb(),
		traceId: text(),
		// Gateway-generated id sent upstream with this attempt (OpenAI
		// `X-Client-Request-Id`, Azure `x-ms-client-request-id`), so a provider
		// report quoting it maps to this row. Null when the provider takes none.
		// Unindexed (rare manual lookups vs an insert per request): bound the
		// lookup by created_at around the report's timestamp, which uses
		// log_created_at_used_model_used_provider_idx.
		upstreamClientRequestId: text(),
		// The provider's own request id from the response (`x-request-id`).
		upstreamRequestId: text(),
		dataRetentionCleanedUp: boolean().default(false),
		dataStorageCost: decimal().notNull().default("0"),
		// Gateway deployment that served the request: "eu" on the EU endpoint,
		// NULL on the default gateway.
		gatewayRegion: text(),
		// Where the serving deployment runs inference ("eu", "us", "global", …),
		// from the packages/models classification. NULL when no catalogue
		// provider served the request.
		inferenceLocation: text(),
		params: json().$type<{
			safety_identifier?: string;
			image_config?: {
				aspect_ratio?: string;
				image_size?: string;
			};
		}>(),
		userAgent: text(),
		plugins: json().$type<string[]>(),
		pluginResults: json().$type<{
			responseHealing?: {
				healed: boolean;
				healingMethod?: string;
			};
		}>(),
		retried: boolean().default(false),
		retriedByLogId: text(),
		internalContentFilter: boolean(),
		gatewayContentFilterResponse:
			jsonb().$type<z.infer<typeof gatewayContentFilterResponseSchema>>(),
		// Outcome of the tiered gateway content filter for sampled requests.
		// Metadata only (categories and scores), so it is kept at every retention level.
		gatewayContentFilterEvaluation:
			jsonb().$type<z.infer<typeof gatewayContentFilterEvaluationSchema>>(),
		responsesApiId: text(),
		responsesApiData: jsonb(),
		// Realtime WebSocket sessions: one log row per billable terminal event
		// (e.g. one per response.done). realtimeUsageKey is a semantic identity
		// such as "response:<upstream_response_id>" so redelivered provider
		// events cannot double-bill (enforced by the partial unique index below).
		realtimeSessionId: text(),
		realtimeUsageKey: text(),
		// Exact billing amount as a decimal string. When set, the worker debits
		// this instead of the float `cost` column, which stays populated for
		// dashboards and legacy queries.
		billingCost: decimal(),
		audioOutputTokens: decimal(),
		audioOutputCost: real(),
		// Sanitized normalized usage plus the exact price snapshot (decimal
		// strings) used to compute billingCost, for billing auditability.
		realtimeUsage: jsonb().$type<{
			usage?: Record<string, number>;
			pricing?: Record<string, string>;
			status?: string;
		}>(),
	},
	(table) => [
		index("log_project_id_created_at_idx").on(table.projectId, table.createdAt),
		index("log_request_id_idx").on(table.requestId),
		// Not unique: fallback attempts and client-propagated trace context share
		// a trace id. Build CONCURRENTLY out of band in prod before deploying.
		index("log_trace_id_idx").on(table.traceId),
		// Index for worker stats queries: WHERE createdAt >= ? AND createdAt < ? GROUP BY usedModel, usedProvider
		index("log_created_at_used_model_used_provider_idx").on(
			table.createdAt,
			table.usedModel,
			table.usedProvider,
		),
		// Partial index for data retention cleanup: created_at for range filtering
		// Only indexes rows that need cleanup (data_retention_cleaned_up = false)
		index("log_data_retention_pending_idx")
			.on(table.createdAt)
			.where(sql`data_retention_cleaned_up = false`),
		// Index for distinct usedModel queries by project
		index("log_project_id_used_model_idx").on(table.projectId, table.usedModel),
		// Partial index for activity-log filtering by session id within a project
		index("log_project_id_session_id_idx")
			.on(table.projectId, table.sessionId, table.createdAt)
			.where(sql`session_id IS NOT NULL`),
		// Index for activity-log filtering by api key. api_key_id is globally
		// unique so it determines the project; no project_id prefix needed.
		index("log_api_key_id_created_at_idx").on(table.apiKeyId, table.createdAt),
		index("log_end_customer_wallet_id_created_at_idx")
			.on(table.endCustomerWalletId, table.createdAt)
			.where(sql`end_customer_wallet_id IS NOT NULL`),
		// Added in its own migration, after the one that creates
		// log.provider_key_id: on a production-sized "log" this must be built
		// out of band with CREATE INDEX CONCURRENTLY, which is only possible once
		// the column exists.
		index("log_provider_key_id_created_at_idx")
			.on(table.providerKeyId, table.createdAt)
			.where(sql`provider_key_id IS NOT NULL`),
		// Serves the per-mapping error drilldowns (admin unstable-mappings, airside
		// incidents). Build CONCURRENTLY out of band in prod before deploying.
		index("log_error_used_provider_used_model_created_at_idx")
			.on(table.usedProvider, table.usedModel, table.createdAt)
			.where(sql`has_error = true`),
		// Latest logs of one used_model, errors or not (admin unstable-mappings
		// model and mapping scopes). Build CONCURRENTLY out of band in prod
		// before deploying.
		index("log_used_model_created_at_idx").on(table.usedModel, table.createdAt),
		// Serves error-filtered log lists per project; the trailing model id lets
		// a model filter run inside the index. Build CONCURRENTLY out of band in
		// prod before deploying.
		index("log_error_project_id_created_at_idx")
			.on(table.projectId, table.createdAt, rootModelIdSql(table.usedModel))
			.where(logErrorSql(table)),
		index("log_end_user_session_id_created_at_idx")
			.on(table.endUserSessionId, table.createdAt)
			.where(sql`end_user_session_id IS NOT NULL`),
		// Content-filtered requests by time, for the admin classifier export.
		// Retention nulls the response after 30 days, which bounds the index.
		// Build CONCURRENTLY out of band in prod before deploying.
		index("log_content_filter_created_at_idx")
			.on(table.createdAt)
			.where(sql`gateway_content_filter_response IS NOT NULL`),
		// Partial index for batch credit processing: only indexes unprocessed logs
		index("log_processed_at_null_idx")
			.on(table.createdAt)
			.where(sql`processed_at IS NULL`),
		// Idempotent realtime billing: one row per (session, usage key) even if
		// the upstream provider redelivers a terminal usage event.
		uniqueIndex("log_realtime_session_usage_key_unique")
			.on(table.realtimeSessionId, table.realtimeUsageKey)
			.where(sql`realtime_usage_key IS NOT NULL`),
		// The realtime spend gate reads an organization's unsettled realtime
		// spend (organization_id = ? AND realtime_session_id IS NOT NULL AND
		// processed_at IS NULL). The partial predicate keeps the index to the
		// unprocessed realtime backlog the worker is still draining rather than
		// every realtime log row ever written.
		index("log_realtime_unsettled_organization_id_idx")
			.on(table.organizationId)
			.where(sql`realtime_session_id IS NOT NULL AND processed_at IS NULL`),
	],
);

export const realtimeSession = snakeCase.table(
	"realtime_session",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		apiKeyId: text()
			.notNull()
			.references(() => apiKey.id, { onDelete: "cascade" }),
		requestedModel: text().notNull(),
		usedModel: text().notNull(),
		usedModelMapping: text(),
		usedProvider: text().notNull(),
		mode: text({
			enum: ["api-keys", "credits", "hybrid"],
		}).notNull(),
		usedMode: text({
			enum: ["api-keys", "credits"],
		}).notNull(),
		// Session id reported by the upstream provider (session.created).
		upstreamSessionId: text(),
		status: text({
			enum: ["open", "closed", "error"],
		})
			.notNull()
			.default("open"),
		closeReason: text(),
		responseCount: integer().notNull().default(0),
		// Running total of exact billed cost across this session's log rows.
		totalCost: decimal().notNull().default("0"),
		bytesIn: integer().notNull().default(0),
		bytesOut: integer().notNull().default(0),
		connectedAt: timestamp().notNull().defaultNow(),
		closedAt: timestamp(),
		lastActivityAt: timestamp(),
	},
	(table) => [
		index("realtime_session_organization_id_created_at_idx").on(
			table.organizationId,
			table.createdAt,
		),
		index("realtime_session_project_id_created_at_idx").on(
			table.projectId,
			table.createdAt,
		),
		index("realtime_session_api_key_id_created_at_idx").on(
			table.apiKeyId,
			table.createdAt,
		),
	],
);

export const videoJob = snakeCase.table(
	"video_job",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		requestId: text().notNull(),
		// Internal id of the log row created when the job is finalized. Used for
		// all internal job<->log lookups instead of matching on requestId.
		logId: text().references(() => log.id, { onDelete: "set null" }),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		apiKeyId: text()
			.notNull()
			.references(() => apiKey.id, { onDelete: "cascade" }),
		// LLM SDK: for jobs created under an end-user session, the
		// concrete session id and owning wallet. Null for normal developer keys.
		endUserSessionId: text().references(() => endUserSession.id, {
			onDelete: "set null",
		}),
		// LLM SDK: for jobs created under an end-user session, the
		// owning wallet. Null for normal developer keys. Read routes enforce that a
		// session may only access its own wallet's jobs (per-end-user isolation
		// within a shared project).
		endCustomerWalletId: text().references(() => wallet.id, {
			onDelete: "set null",
		}),
		mode: text({
			enum: ["api-keys", "credits", "hybrid"],
		}).notNull(),
		usedMode: text({
			enum: ["api-keys", "credits"],
		}).notNull(),
		model: text().notNull(),
		requestedProvider: text(),
		usedProvider: text().notNull(),
		usedModel: text().notNull(),
		// Airside routing settings at submission time. Finalization can happen
		// hours later, so the worker copies these snapshots to the log instead of
		// reading whichever settings happen to be live then.
		providerMarginPercent: real(),
		providerDiscountPercent: real(),
		providerConfigIndex: integer(),
		// Managed provider credential that created the job, when one served it.
		// Polling, cancellation and content retrieval happen minutes to hours
		// later — often from the worker — and some providers scope job
		// visibility to the creating credential, so the exact row is pinned here
		// rather than re-selected. NULL means the job was created from an
		// organization's BYOK key or from the provider's LLM_* env vars.
		managedProviderKeyId: text().references(() => providerKey.id, {
			onDelete: "set null",
		}),
		// BYOK credential used at submission, for spend attribution. Account-scoped
		// queues (fal) also pin polling to this key; other providers re-resolve
		// an active organization key.
		providerKeyId: text().references(() => providerKey.id, {
			onDelete: "set null",
		}),
		upstreamId: text().notNull(),
		prompt: text().notNull(),
		status: text({
			enum: [
				"queued",
				"in_progress",
				"completed",
				"failed",
				"canceled",
				"expired",
			],
		})
			.notNull()
			.default("queued"),
		progress: integer().notNull().default(0),
		error: jsonb().$type<{
			code?: string;
			message: string;
			details?: unknown;
		}>(),
		contentUrl: text(),
		storageProvider: text(),
		storageBucket: text(),
		storageObjectPath: text(),
		storageUri: text(),
		storageExpiresAt: timestamp(),
		contentType: text(),
		completedAt: timestamp(),
		expiresAt: timestamp(),
		lastPolledAt: timestamp(),
		nextPollAt: timestamp().notNull().defaultNow(),
		pollAttemptCount: integer().notNull().default(0),
		callbackUrl: text(),
		callbackSecret: text(),
		callbackStatus: text({
			enum: ["none", "pending", "delivered", "failed"],
		})
			.notNull()
			.default("none"),
		callbackEventId: text(),
		callbackEventType: text(),
		callbackDeliveredAt: timestamp(),
		resultLoggedAt: timestamp(),
		// Billed cost, stamped by the worker at finalization (null until then).
		cost: real(),
		videoOutputCost: real(),
		imageInputCost: real(),
		routingMetadata: jsonb().$type<RoutingMetadataBase>(),
		upstreamCreateResponse: jsonb(),
		upstreamStatusResponse: jsonb(),
	},
	(table) => [
		index("video_job_project_id_created_at_idx").on(
			table.projectId,
			table.createdAt,
		),
		index("video_job_status_next_poll_at_idx").on(
			table.status,
			table.nextPollAt,
		),
		index("video_job_upstream_id_idx").on(table.upstreamId),
		index("video_job_log_id_idx").on(table.logId),
		// Unfinalized jobs per org: the gateway sums their reserved spend on
		// every video submission.
		index("video_job_org_pending_idx")
			.on(table.organizationId)
			.where(sql`${table.logId} is null`),
		index("video_job_callback_status_idx").on(table.callbackStatus),
		index("video_job_end_user_session_id_idx").on(table.endUserSessionId),
	],
);

export const webhookDeliveryLog = snakeCase.table(
	"webhook_delivery_log",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		videoJobId: text()
			.notNull()
			.references(() => videoJob.id, { onDelete: "cascade" }),
		eventId: text().notNull(),
		eventType: text().notNull(),
		targetUrl: text().notNull(),
		attempt: integer().notNull().default(1),
		status: text({
			enum: ["pending", "retrying", "delivered", "failed"],
		})
			.notNull()
			.default("pending"),
		lastTriedAt: timestamp(),
		nextRetryAt: timestamp().notNull().defaultNow(),
		deliveredAt: timestamp(),
		requestHeaders: jsonb(),
		requestBody: jsonb(),
		responseStatus: integer(),
		responseBody: text(),
		error: text(),
	},
	(table) => [
		index("webhook_delivery_log_video_job_id_idx").on(table.videoJobId),
		index("webhook_delivery_log_status_next_retry_at_idx").on(
			table.status,
			table.nextRetryAt,
		),
	],
);

export const passkey = snakeCase.table(
	"passkey",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text(),
		publicKey: text().notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		credentialID: text().notNull(),
		counter: integer().notNull(),
		deviceType: text(),
		backedUp: boolean(),
		transports: text(),
		aaguid: text(),
	},
	(table) => [index("passkey_user_id_idx").on(table.userId)],
);

// SSO provider connections managed by the Better Auth `sso` plugin. The plugin
// reads/writes this table via the drizzle adapter (registered as model
// `ssoProvider`). `organizationId` links a connection to one of our
// organizations; the app enforces org-scoped access to it.
export const ssoProvider = snakeCase.table(
	"sso_provider",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		issuer: text().notNull(),
		domain: text().notNull(),
		oidcConfig: text(),
		samlConfig: text(),
		userId: text().references(() => user.id, { onDelete: "set null" }),
		providerId: text().notNull().unique(),
		// IdP vendor; drives the SAML attribute mapping and the vendor-specific
		// field-name hints shown next to the SP URLs in the dashboard.
		providerType: text({ enum: ["okta", "entra", "generic"] })
			.notNull()
			.default("generic"),
		organizationId: text().references(() => organization.id, {
			onDelete: "cascade",
		}),
		// When true, users whose email domain matches this connection may only
		// sign in via SSO; password/social/passkey sessions are rejected.
		enforced: boolean().notNull().default(false),
		// Better Auth's SSO domain-verification flag. The plugin refuses SAML
		// sign-in through an unverified provider, and only implicitly links an
		// SSO login to an existing user (e.g. one pre-provisioned via SCIM) when
		// the provider's domain is verified and the asserted email is on it. On
		// the hosted service it is set only after DNS TXT proof of every domain
		// in `domain` (see lib/sso-domain-verification.ts); self-hosted installs
		// trust their org admins and set it at registration.
		domainVerified: boolean().notNull().default(false),
		// Domains an already-verified connection added that still await DNS
		// proof (comma-separated). They are kept out of `domain` so they grant
		// no trust and existing logins keep working until they are verified.
		pendingDomains: text(),
		// Random value the org publishes as a DNS TXT record to prove it owns
		// the connection's domains.
		domainVerificationToken: text(),
	},
	(table) => [
		index("sso_provider_organization_id_idx").on(table.organizationId),
		index("sso_provider_domain_idx").on(table.domain),
	],
);

// SCIM bearer tokens for directory provisioning. This is our own table (NOT a
// Better Auth plugin table): the custom SCIM 2.0 router authenticates Okta by
// hashing the incoming bearer and matching `tokenHash`, which resolves the
// `organizationId` that scopes every provisioning operation.
export const scimToken = snakeCase.table(
	"scim_token",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		tokenHash: text().notNull().unique(),
		maskedToken: text().notNull(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// The linked SSO connection's `providerId`; SCIM-provisioned users get an
		// `account` row for this provider so they can subsequently sign in via SSO.
		ssoProviderId: text(),
		createdBy: text().references(() => user.id, { onDelete: "set null" }),
		lastUsedAt: timestamp(),
		status: text({
			enum: ["active", "deleted"],
		})
			.notNull()
			.default("active"),
	},
	(table) => [index("scim_token_organization_id_idx").on(table.organizationId)],
);

// SCIM groups pushed by the IdP (Okta). Membership drives role assignment via
// `ssoRoleMapping`. Scoped to one organization by the SCIM token used.
export const scimGroup = snakeCase.table(
	"scim_group",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		externalId: text(),
		displayName: text().notNull(),
	},
	(table) => [
		index("scim_group_organization_id_idx").on(table.organizationId),
		uniqueIndex("scim_group_org_display_name_unique").on(
			table.organizationId,
			table.displayName,
		),
	],
);

export const scimGroupMember = snakeCase.table(
	"scim_group_member",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		scimGroupId: text()
			.notNull()
			.references(() => scimGroup.id, { onDelete: "cascade" }),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(table) => [
		uniqueIndex("scim_group_member_group_user_unique").on(
			table.scimGroupId,
			table.userId,
		),
		index("scim_group_member_user_id_idx").on(table.userId),
	],
);

// Admin-defined mapping from a SCIM/IdP group name to an organization role.
// Users get the highest-precedence mapped role among their groups; owners are
// never auto-demoted (see routes/scim.ts).
export const ssoRoleMapping = snakeCase.table(
	"sso_role_mapping",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		groupName: text().notNull(),
		role: text({
			enum: ["owner", "admin", "project_admin", "developer"],
		}).notNull(),
	},
	(table) => [
		uniqueIndex("sso_role_mapping_org_group_unique").on(
			table.organizationId,
			table.groupName,
		),
	],
);

// Admin-defined mapping from a SCIM/IdP group name to an organization team.
// One developer can inherit one team; when several mapped groups apply, the
// alphabetically first group name wins (see lib/sso-teams.ts).
export const ssoTeamMapping = snakeCase.table(
	"sso_team_mapping",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		groupName: text().notNull(),
		teamId: text()
			.notNull()
			.references(() => organizationTeam.id, { onDelete: "cascade" }),
	},
	(table) => [
		uniqueIndex("sso_team_mapping_org_group_unique").on(
			table.organizationId,
			table.groupName,
		),
		index("sso_team_mapping_team_id_idx").on(table.teamId),
	],
);

// Default project grants for `developer` members provisioned via SSO/SCIM.
// Owners/admins already have implicit access to every project, so this only
// affects developer provisioning: when a new SSO/SCIM member is created they
// receive a `userProject` grant for each project listed here. When an org has
// no rows, provisioning falls back to the org's first (default) project so SSO
// members can see something out of the box.
export const ssoDefaultProject = snakeCase.table(
	"sso_default_project",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
	},
	(table) => [
		uniqueIndex("sso_default_project_org_project_unique").on(
			table.organizationId,
			table.projectId,
		),
		index("sso_default_project_organization_id_idx").on(table.organizationId),
	],
);

export const paymentMethod = snakeCase.table(
	"payment_method",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp().notNull().defaultNow(),
		stripePaymentMethodId: text().notNull(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		type: text().notNull(), // "card", "sepa_debit", etc.
		isDefault: boolean().notNull().default(false),
	},
	(table) => [
		index("payment_method_organization_id_idx").on(table.organizationId),
	],
);

export const organizationAction = snakeCase.table(
	"organization_action",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		type: text({
			enum: ["credit", "debit"],
		}).notNull(),
		amount: decimal().notNull(),
		description: text(),
	},
	(table) => [
		index("organization_action_organization_id_idx").on(table.organizationId),
	],
);

export const lock = snakeCase.table("lock", {
	id: text().primaryKey().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	key: text().notNull().unique(),
});

export const chatProject = snakeCase.table(
	"chat_project",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		description: text().notNull().default(""),
		// Custom instructions prepended to the system prompt of chats in this
		// project, like Claude's project instructions.
		instructions: text().notNull().default(""),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Same semantics as chat.organizationId: null means the default
		// "Chat plan" context.
		organizationId: text().references(() => organization.id, {
			onDelete: "set null",
		}),
	},
	(table) => [index("chat_project_user_id_idx").on(table.userId)],
);

export const chatProjectFile = snakeCase.table(
	"chat_project_file",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text()
			.notNull()
			.references(() => chatProject.id, { onDelete: "cascade" }),
		name: text().notNull(),
		mimeType: text().notNull(),
		size: integer().notNull(),
		// Full extracted text content of the file, kept for viewing and
		// re-indexing. Chunked copies live in chat_project_file_chunk.
		content: text().notNull(),
		status: text({
			enum: ["processing", "ready", "error"],
		})
			.notNull()
			.default("processing"),
		error: text(),
		chunkCount: integer().notNull().default(0),
	},
	(table) => [index("chat_project_file_project_id_idx").on(table.projectId)],
);

export const chatProjectFileChunk = snakeCase.table(
	"chat_project_file_chunk",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		fileId: text()
			.notNull()
			.references(() => chatProjectFile.id, { onDelete: "cascade" }),
		// Denormalized so retrieval can load all of a project's chunks without
		// joining through chat_project_file.
		projectId: text()
			.notNull()
			.references(() => chatProject.id, { onDelete: "cascade" }),
		chunkIndex: integer().notNull(),
		content: text().notNull(),
		embedding: jsonb().$type<number[]>().notNull(),
	},
	(table) => [
		index("chat_project_file_chunk_file_id_idx").on(table.fileId),
		index("chat_project_file_chunk_project_id_idx").on(table.projectId),
	],
);

export const chatProjectMemory = snakeCase.table(
	"chat_project_memory",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text()
			.notNull()
			.references(() => chatProject.id, { onDelete: "cascade" }),
		content: text().notNull(),
		// "manual" = added by the user on the project page; "auto" = extracted
		// from a chat exchange by the memory extraction model.
		source: text({
			enum: ["manual", "auto"],
		})
			.notNull()
			.default("manual"),
	},
	(table) => [index("chat_project_memory_project_id_idx").on(table.projectId)],
);

export const chat = snakeCase.table(
	"chat",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		title: text().notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// The organization context the chat was created under. Null means the
		// default "Chat plan" context (legacy rows are treated as such). Used to
		// keep chat history separated per selected organization. On org deletion
		// the chat reverts to the Chat plan context rather than being removed.
		organizationId: text().references(() => organization.id, {
			onDelete: "set null",
		}),
		model: text().notNull(),
		status: text({
			enum: ["active", "archived", "deleted"],
		}).default("active"),
		webSearch: boolean().default(false),
		pinned: boolean().notNull().default(false),
		comparisonEnabled: boolean().notNull().default(false),
		parentChatId: text().references((): AnyPgColumn => chat.id, {
			onDelete: "cascade",
		}),
		// Chat project (knowledge base) this chat belongs to, if any.
		projectId: text().references(() => chatProject.id, {
			onDelete: "set null",
		}),
	},
	(table) => [
		index("chat_user_id_idx").on(table.userId),
		index("chat_project_id_idx").on(table.projectId),
	],
);

export const chatShare = snakeCase.table(
	"chat_share",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		deletedAt: timestamp(),
		chatId: text()
			.notNull()
			.references(() => chat.id, { onDelete: "cascade" }),
		organizationId: text().references(() => organization.id, {
			onDelete: "cascade",
		}),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		title: text().notNull(),
		model: text().notNull(),
		allowDiscovery: boolean().notNull().default(false),
		allowForking: boolean().notNull().default(false),
		messages: jsonb().notNull(),
	},
	(table) => [
		uniqueIndex("chat_share_active_chat_id_public_unique")
			.on(table.chatId)
			.where(
				sql`${table.deletedAt} IS NULL AND ${table.organizationId} IS NULL`,
			),
		uniqueIndex("chat_share_active_chat_id_org_unique")
			.on(table.chatId, table.organizationId)
			.where(
				sql`${table.deletedAt} IS NULL AND ${table.organizationId} IS NOT NULL`,
			),
		index("chat_share_chat_id_idx").on(table.chatId),
		index("chat_share_organization_id_idx").on(table.organizationId),
		index("chat_share_deleted_at_idx").on(table.deletedAt),
	],
);

export const message = snakeCase.table(
	"message",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		chatId: text()
			.notNull()
			.references(() => chat.id, { onDelete: "cascade" }),
		role: text({
			enum: ["user", "assistant", "system"],
		}).notNull(),
		content: text(), // Made nullable to support image-only messages
		images: text(), // JSON string to store images array
		audios: text(), // JSON string to store audio attachments array
		documents: text(), // JSON string to store document attachments array
		reasoning: text(), // Reasoning content from AI models
		tools: text(), // JSON string to store tool call parts
		sources: text(), // JSON string to store web search source citations
		metadata: jsonb().$type<Record<string, unknown>>(),
		sequence: integer().notNull(), // To maintain message order
	},
	(table) => [index("message_chat_id_idx").on(table.chatId)],
);

export const chatSupportConversation = snakeCase.table(
	"chat_support_conversation",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		clientId: text(),
		// Owner. Conversations are resolved by clientId only within this user.
		userId: text().references(() => user.id, { onDelete: "set null" }),
		name: text(),
		email: text(),
		ipAddress: text(),
		userAgent: text(),
		messageCount: integer().notNull().default(0),
		escalatedAt: timestamp(),
		archivedAt: timestamp(),
		resolvedAt: timestamp(),
		rating: integer(),
	},
	(table) => [
		index("chat_support_conversation_created_at_idx").on(table.createdAt),
		index("chat_support_conversation_client_id_idx").on(table.clientId),
		check(
			"chat_support_conversation_rating_check",
			sql`${table.rating} IS NULL OR (${table.rating} >= 0 AND ${table.rating} <= 5)`,
		),
	],
);

export const chatSupportMessage = snakeCase.table(
	"chat_support_message",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		conversationId: text()
			.notNull()
			.references(() => chatSupportConversation.id, { onDelete: "cascade" }),
		role: text({
			enum: ["user", "assistant", "admin"],
		}).notNull(),
		content: text().notNull(),
		sequence: integer().notNull(),
		reaction: text({
			enum: ["like", "dislike"],
		}),
	},
	(table) => [
		index("chat_support_message_conversation_id_idx").on(table.conversationId),
		check(
			"chat_support_message_reaction_check",
			sql`${table.reaction} IS NULL OR ${table.reaction} IN ('like', 'dislike')`,
		),
	],
);

export const chatSupportReadStatus = snakeCase.table(
	"chat_support_read_status",
	{
		id: text().primaryKey().$defaultFn(shortid),
		conversationId: text()
			.notNull()
			.references(() => chatSupportConversation.id, { onDelete: "cascade" }),
		adminUserId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		lastReadMessageCount: integer().notNull().default(0),
		readAt: timestamp().notNull().defaultNow(),
	},
	(table) => [
		uniqueIndex("chat_support_read_status_conv_admin_idx").on(
			table.conversationId,
			table.adminUserId,
		),
	],
);

export const installation = snakeCase.table("installation", {
	id: text().primaryKey().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	uuid: text().notNull().unique(),
	type: text().notNull(),
});

// Admin-toggleable global settings, one row per setting key. `enabled` is the
// on/off state; `value` carries the setting's payload when it needs one (e.g.
// the blocked signup country list).
export const systemSetting = snakeCase.table("system_setting", {
	id: text().primaryKey(),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	enabled: boolean().notNull(),
	value: text(),
});

export const provider = snakeCase.table(
	"provider",
	{
		id: text().primaryKey(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		name: text().notNull(),
		description: text().notNull(),
		cancellation: boolean(),
		color: text(),
		website: text(),
		announcement: text(),
		status: text({
			enum: ["active", "inactive"],
		})
			.notNull()
			.default("active"),
		logsCount: integer().notNull().default(0),
		errorsCount: integer().notNull().default(0),
		clientErrorsCount: integer().notNull().default(0),
		gatewayErrorsCount: integer().notNull().default(0),
		upstreamErrorsCount: integer().notNull().default(0),
		cachedCount: integer().notNull().default(0),
		avgTimeToFirstToken: real(),
		avgTimeToFirstReasoningToken: real(),
		statsUpdatedAt: timestamp(),
	},
	(table) => [index("provider_status_idx").on(table.status)],
);

export const model = snakeCase.table(
	"model",
	{
		id: text().primaryKey(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		releasedAt: timestamp().defaultNow().notNull(),
		name: text().default("(empty)").notNull(),
		aliases: json().$type<string[]>().default([]).notNull(),
		description: text().default("(empty)").notNull(),
		family: text().notNull(),
		free: boolean().default(false).notNull(),
		output: json().$type<string[]>().default(["text"]).notNull(),
		imageInputRequired: boolean().default(false).notNull(),
		stability: text({
			enum: ["stable", "beta", "unstable", "experimental"],
		})
			.default("stable")
			.notNull(),
		status: text({
			enum: ["active", "inactive"],
		})
			.notNull()
			.default("active"),
		logsCount: integer().notNull().default(0),
		errorsCount: integer().notNull().default(0),
		clientErrorsCount: integer().notNull().default(0),
		gatewayErrorsCount: integer().notNull().default(0),
		upstreamErrorsCount: integer().notNull().default(0),
		cachedCount: integer().notNull().default(0),
		avgTimeToFirstToken: real(),
		avgTimeToFirstReasoningToken: real(),
		statsUpdatedAt: timestamp(),
	},
	(table) => [index("model_status_idx").on(table.status)],
);

export const modelProviderMapping = snakeCase.table(
	"model_provider_mapping",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		modelId: text()
			.notNull()
			.references(() => model.id, { onDelete: "cascade" }),
		providerId: text()
			.notNull()
			.references(() => provider.id, { onDelete: "cascade" }),
		externalId: text().notNull(),
		apiFormat: text({
			enum: [
				"provider-native",
				"openai-chat-completions",
				"openai-responses",
				"google-vertex",
				"anthropic-messages",
			],
		}).$type<RequestApiFormat>(),
		region: text(),
		// Airside decision listings, served on `/v1/decisions`. Static rows
		// keep their catalogue definition.
		decisions: boolean().notNull().default(false),
		source: text({ enum: ["catalogue", "airside"] })
			.notNull()
			.default("catalogue"),
		inputPrice: decimal(),
		outputPrice: decimal(),
		cachedInputPrice: decimal(),
		cacheWriteInputPrice: decimal(),
		cacheWriteInputPrice1h: decimal(),
		cacheReadInputPrice: decimal(),
		imageInputPrice: decimal(),
		requestPrice: decimal(),
		quantization: text().$type<Quantization>(),
		contextSize: integer(),
		maxOutput: integer(),
		minCacheableTokens: integer(),
		maxTemperature: real(),
		supportsDeveloperRole: boolean(),
		supportsAssistantPrefill: boolean(),
		// Most images a chat request may carry; null means no known limit.
		maxChatInputImages: integer(),
		streaming: boolean().notNull().default(false),
		vision: boolean(),
		audio: boolean(),
		reasoning: boolean(),
		reasoningMaxTokens: boolean().notNull().default(false),
		reasoningOutput: text(),
		// Populated for Airside-materialized mappings; static-catalogue rows
		// keep null and are served from the shared mapping definition instead.
		reasoningEfforts: json().$type<string[]>(),
		tools: boolean(),
		// Which `tool_choice` modes the upstream accepts; null/empty means all
		// of them. Populated for Airside-materialized mappings only — static
		// rows keep their catalogue definition.
		supportedToolChoices: json().$type<ToolChoiceMode[]>(),
		// Inline remote image URLs as data URLs before the upstream call. Like
		// supportedToolChoices, populated for Airside-materialized mappings only.
		requiresBase64Images: boolean(),
		jsonOutput: boolean().default(false).notNull(),
		jsonOutputSchema: boolean().default(false).notNull(),
		webSearch: boolean().default(false).notNull(),
		webSearchPrice: decimal(),
		webSearchForcedOnly: boolean(),
		// Chat Completions web search wire format (see `WebSearchFormat`).
		// Populated for Airside-materialized mappings only.
		webSearchFormat: text({ enum: ["web_search_options", "web_search_tool"] }),
		stability: text({
			enum: ["stable", "beta", "unstable", "experimental"],
		})
			.default("stable")
			.notNull(),
		supportedParameters: json().$type<string[]>(),
		test: text({
			enum: ["skip", "only"],
		}),
		deprecatedAt: timestamp(),
		deactivatedAt: timestamp(),
		status: text({
			enum: ["active", "inactive"],
		})
			.notNull()
			.default("active"),
		logsCount: integer().notNull().default(0),
		errorsCount: integer().notNull().default(0),
		clientErrorsCount: integer().notNull().default(0),
		gatewayErrorsCount: integer().notNull().default(0),
		upstreamErrorsCount: integer().notNull().default(0),
		cachedCount: integer().notNull().default(0),
		avgTimeToFirstToken: real(),
		avgTimeToFirstReasoningToken: real(),
		statsUpdatedAt: timestamp(),
	},
	(table) => [
		unique().on(table.modelId, table.providerId, table.region),
		index("model_provider_mapping_status_model_id_idx").on(
			table.status,
			table.modelId,
		),
		index("model_provider_mapping_source_status_idx").on(
			table.source,
			table.status,
		),
	],
);

export const aggregationProgress = snakeCase.table(
	"aggregation_progress",
	{
		job: text().notNull(),
		bucketTimestamp: timestamp().notNull(),
		refreshedAt: timestamp(),
		finalizedAt: timestamp(),
	},
	(t) => [
		uniqueIndex().on(t.job, t.bucketTimestamp),
		index().on(t.bucketTimestamp),
		// Prefix LIKE lookups (airside verification keys) cannot use the
		// collation-aware unique index.
		index("aggregation_progress_job_pattern_index").on(
			t.job.op("text_pattern_ops"),
		),
	],
);

function mappingPerformanceColumns() {
	return {
		performanceRequestCount: integer().notNull().default(0),
		performanceGatewayErrors: integer().notNull().default(0),
		performanceUpstreamErrors: integer().notNull().default(0),
		effectiveTtftMs: bigint({ mode: "number" }).notNull().default(0),
		effectiveTtftCount: integer().notNull().default(0),
		responseDurationMs: bigint({ mode: "number" }).notNull().default(0),
		responseCount: integer().notNull().default(0),
		throughputDurationMs: bigint({ mode: "number" }).notNull().default(0),
		throughputOutputTokens: bigint({ mode: "number" }).notNull().default(0),
	};
}

export const modelProviderMappingHistory = snakeCase.table(
	"model_provider_mapping_history",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		modelId: text().notNull(), // LLMGateway model name (e.g., "gpt-4")
		providerId: text().notNull(), // Provider ID (e.g., "openai")
		modelProviderMappingId: text().notNull(), // Reference to the exact model_provider_mapping.id
		// Billing mode is part of the history grain so admin usage views can
		// narrow every metric, not only request counts and spend.
		usedMode: text({ enum: ["credits", "api-keys", "unknown"] })
			.notNull()
			.default("unknown"),
		// Unique timestamp key for one-minute intervals (rounded down to the minute)
		minuteTimestamp: timestamp().notNull(),
		logsCount: integer().notNull().default(0),
		errorsCount: integer().notNull().default(0),
		clientErrorsCount: integer().notNull().default(0),
		gatewayErrorsCount: integer().notNull().default(0),
		upstreamErrorsCount: integer().notNull().default(0),
		// Subsets of gateway/upstream errors on attempts the gateway retried
		// elsewhere, so error-rate alerts can ignore failures callers never saw.
		retriedGatewayErrorsCount: integer().notNull().default(0),
		retriedUpstreamErrorsCount: integer().notNull().default(0),
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		cachedCount: integer().notNull().default(0),
		totalInputTokens: integer().notNull().default(0),
		totalOutputTokens: integer().notNull().default(0),
		totalTokens: integer().notNull().default(0),
		totalReasoningTokens: integer().notNull().default(0),
		totalCachedTokens: integer().notNull().default(0),
		totalCacheWriteTokens: integer().notNull().default(0),
		totalDuration: integer().notNull().default(0),
		totalTimeToFirstToken: integer().notNull().default(0),
		totalTimeToFirstReasoningToken: integer().notNull().default(0),
		// Number of logs that actually contributed a time-to-first-token sample.
		// Only streamed, non-cached, non-errored requests record one, so this is
		// the correct denominator for the average — dividing the sum by the
		// request count instead would dilute it with every non-streaming request.
		timeToFirstTokenCount: integer().notNull().default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		...mappingPerformanceColumns(),
		totalCost: real().notNull().default(0),
		// Per-token-type slices of totalCost, so the admin dashboard can attribute
		// spend to input/cached/cache-write/output tokens instead of only showing one
		// lump sum. They do not necessarily add up to totalCost, which also covers
		// per-request, image, audio and video charges.
		totalInputCost: real().notNull().default(0),
		totalOutputCost: real().notNull().default(0),
		totalCachedInputCost: real().notNull().default(0),
		totalCacheWriteInputCost: real().notNull().default(0),
		// Service-tier coverage. `explicit` counts requests that asked for a
		// premium tier themselves; `implicit` counts the dev-plan default the
		// gateway applies on the org's behalf, which still narrows routing to
		// tier-capable mappings even though the client never asked for it — the
		// two must stay separate or that narrowing is invisible. `served` counts
		// requests the provider confirmed it processed at a premium tier.
		//
		// `unconfirmed` counts requests sent at a tier the response never
		// confirmed. It deliberately does NOT claim a downgrade: a null
		// usedServiceTier means either Google downgraded to standard, or the
		// provider reports no tier at all (Fireworks). Both are billed at the
		// standard rate because billing follows the served tier, which is what
		// makes the count worth watching either way.
		serviceTierExplicitCount: integer().notNull().default(0),
		serviceTierImplicitCount: integer().notNull().default(0),
		serviceTierServedCount: integer().notNull().default(0),
		serviceTierUnconfirmedCount: integer().notNull().default(0),
		// Routing metrics for requests sent at the flex and priority service
		// tiers (by requestedServiceTier); the standard tier is the remainder.
		// Routing scores each tier on its own traffic, so flex load-shedding
		// does not count against a provider's uptime for standard requests.
		flexLogsCount: integer().notNull().default(0),
		flexClientErrorsCount: integer().notNull().default(0),
		flexGatewayErrorsCount: integer().notNull().default(0),
		flexUpstreamErrorsCount: integer().notNull().default(0),
		flexTotalOutputTokens: integer().notNull().default(0),
		flexTotalDuration: integer().notNull().default(0),
		flexTotalTimeToFirstToken: integer().notNull().default(0),
		flexTotalTimeToFirstReasoningToken: integer().notNull().default(0),
		flexTimeToFirstTokenCount: integer().notNull().default(0),
		flexTimeToFirstReasoningTokenCount: integer().notNull().default(0),
		priorityLogsCount: integer().notNull().default(0),
		priorityClientErrorsCount: integer().notNull().default(0),
		priorityGatewayErrorsCount: integer().notNull().default(0),
		priorityUpstreamErrorsCount: integer().notNull().default(0),
		priorityTotalOutputTokens: integer().notNull().default(0),
		priorityTotalDuration: integer().notNull().default(0),
		priorityTotalTimeToFirstToken: integer().notNull().default(0),
		priorityTotalTimeToFirstReasoningToken: integer().notNull().default(0),
		priorityTimeToFirstTokenCount: integer().notNull().default(0),
		priorityTimeToFirstReasoningTokenCount: integer().notNull().default(0),
	},
	(table) => [
		// Unique constraint ensures one record per mapping-minute combination
		unique("mpm_history_mapping_minute_mode_unique").on(
			table.modelProviderMappingId,
			table.minuteTimestamp,
			table.usedMode,
		),
		// Index for ORDER BY minuteTimestamp DESC queries
		index("model_provider_mapping_history_minute_timestamp_idx").on(
			table.minuteTimestamp,
		),
		// Composite index for aggregation queries by providerId
		index("model_provider_mapping_history_minute_timestamp_provider_id_idx").on(
			table.minuteTimestamp,
			table.providerId,
		),
		// Composite index for aggregation queries by modelId
		index("model_provider_mapping_history_minute_timestamp_model_id_idx").on(
			table.minuteTimestamp,
			table.modelId,
		),
		// Index for admin model detail queries (filter by model + time range)
		index("model_provider_mapping_history_model_id_minute_timestamp_idx").on(
			table.modelId,
			table.minuteTimestamp,
		),
		// Index for admin provider+model mapping queries
		index("model_provider_mapping_history_id_ts_idx").on(
			table.providerId,
			table.modelId,
			table.minuteTimestamp,
		),
		// Covering index for the public provider stats aggregation
		// (filter by minuteTimestamp range, group by providerId, sum metrics).
		// Including the summed columns as trailing keys enables an index-only
		// scan so Postgres never has to touch the heap for this query. The v2
		// suffix is a new name rather than a rebuild in place, so production can
		// build the replacement CONCURRENTLY before this migration runs — a
		// rebuild under the same name would lock a table the worker writes to
		// every minute for the duration of the scan.
		index("model_provider_mapping_history_provider_stats_v4_idx").on(
			table.minuteTimestamp,
			table.usedMode,
			table.providerId,
			table.logsCount,
			table.errorsCount,
			table.clientErrorsCount,
			table.cachedCount,
			table.totalTimeToFirstToken,
			table.timeToFirstTokenCount,
			table.totalOutputTokens,
			table.totalDuration,
		),
	],
);

export const modelHistory = snakeCase.table(
	"model_history",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		modelId: text().notNull(),
		usedMode: text({ enum: ["credits", "api-keys", "unknown"] })
			.notNull()
			.default("unknown"),
		// Unique timestamp key for one-minute intervals (rounded down to the minute)
		minuteTimestamp: timestamp().notNull(),
		logsCount: integer().notNull().default(0),
		errorsCount: integer().notNull().default(0),
		clientErrorsCount: integer().notNull().default(0),
		gatewayErrorsCount: integer().notNull().default(0),
		upstreamErrorsCount: integer().notNull().default(0),
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		cachedCount: integer().notNull().default(0),
		totalInputTokens: integer().notNull().default(0),
		totalOutputTokens: integer().notNull().default(0),
		totalTokens: integer().notNull().default(0),
		totalReasoningTokens: integer().notNull().default(0),
		totalCachedTokens: integer().notNull().default(0),
		totalCacheWriteTokens: integer().notNull().default(0),
		totalDuration: integer().notNull().default(0),
		totalTimeToFirstToken: integer().notNull().default(0),
		totalTimeToFirstReasoningToken: integer().notNull().default(0),
		// See model_provider_mapping_history: the denominator for the TTFT
		// average, counting only requests that produced a first-token sample.
		timeToFirstTokenCount: integer().notNull().default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		totalCost: real().notNull().default(0),
		// See model_provider_mapping_history: per-token-type slices of totalCost.
		totalInputCost: real().notNull().default(0),
		totalOutputCost: real().notNull().default(0),
		totalCachedInputCost: real().notNull().default(0),
		totalCacheWriteInputCost: real().notNull().default(0),
		// See model_provider_mapping_history: service-tier coverage counters. These
		// are the model-level totals, i.e. the denominator for "what share of this
		// model's traffic carries a service tier".
		serviceTierExplicitCount: integer().notNull().default(0),
		serviceTierImplicitCount: integer().notNull().default(0),
		serviceTierServedCount: integer().notNull().default(0),
		serviceTierUnconfirmedCount: integer().notNull().default(0),
	},
	(table) => [
		// Unique constraint ensures one record per model-minute combination
		unique("model_history_model_minute_mode_unique").on(
			table.modelId,
			table.minuteTimestamp,
			table.usedMode,
		),
		// Index for ORDER BY minuteTimestamp DESC queries
		index("model_history_minute_timestamp_idx").on(table.minuteTimestamp),
		// Index for admin model history queries (filter by model + time range)
		index("model_history_model_id_minute_timestamp_idx").on(
			table.modelId,
			table.minuteTimestamp,
		),
	],
);

// Hourly rollup of model_provider_mapping_history. Each row summarizes one
// hour by summing the 60 minute rows for a mapping, for cheap long-range
// queries that don't need minute granularity.
export const modelProviderMappingHistoryHourly = snakeCase.table(
	"model_provider_mapping_history_hourly",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		modelId: text().notNull(), // LLMGateway model name (e.g., "gpt-4")
		providerId: text().notNull(), // Provider ID (e.g., "openai")
		modelProviderMappingId: text().notNull(), // Reference to the exact model_provider_mapping.id
		usedMode: text({ enum: ["credits", "api-keys", "unknown"] })
			.notNull()
			.default("unknown"),
		// Unique timestamp key for one-hour intervals (rounded down to the hour)
		hourTimestamp: timestamp().notNull(),
		logsCount: integer().notNull().default(0),
		errorsCount: integer().notNull().default(0),
		clientErrorsCount: integer().notNull().default(0),
		gatewayErrorsCount: integer().notNull().default(0),
		upstreamErrorsCount: integer().notNull().default(0),
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		cachedCount: integer().notNull().default(0),
		// Token totals sum 60 minute rows, so a high-volume hour can exceed the
		// 32-bit integer range; use bigint to avoid overflow on the rollup.
		totalInputTokens: bigint({ mode: "number" }).notNull().default(0),
		totalOutputTokens: bigint({ mode: "number" }).notNull().default(0),
		totalTokens: bigint({ mode: "number" }).notNull().default(0),
		totalReasoningTokens: bigint({ mode: "number" }).notNull().default(0),
		totalCachedTokens: bigint({ mode: "number" }).notNull().default(0),
		totalCacheWriteTokens: bigint({ mode: "number" }).notNull().default(0),
		// Same for the latency totals, in milliseconds: about 600 requests in
		// flight for the whole hour pass the 32-bit range.
		totalDuration: bigint({ mode: "number" }).notNull().default(0),
		totalTimeToFirstToken: bigint({ mode: "number" }).notNull().default(0),
		totalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		// See model_provider_mapping_history: the denominator for the TTFT
		// average, counting only requests that produced a first-token sample.
		timeToFirstTokenCount: integer().notNull().default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		...mappingPerformanceColumns(),
		totalCost: real().notNull().default(0),
		// See model_provider_mapping_history: per-token-type slices of totalCost.
		totalInputCost: real().notNull().default(0),
		totalOutputCost: real().notNull().default(0),
		totalCachedInputCost: real().notNull().default(0),
		totalCacheWriteInputCost: real().notNull().default(0),
		// See model_provider_mapping_history: service-tier coverage counters.
		serviceTierExplicitCount: integer().notNull().default(0),
		serviceTierImplicitCount: integer().notNull().default(0),
		serviceTierServedCount: integer().notNull().default(0),
		serviceTierUnconfirmedCount: integer().notNull().default(0),
	},
	(table) => [
		// Unique constraint ensures one record per mapping-hour combination
		unique("mpm_history_mapping_hour_mode_unique").on(
			table.modelProviderMappingId,
			table.hourTimestamp,
			table.usedMode,
		),
		// Index for ORDER BY hourTimestamp DESC queries
		index("mpm_history_hourly_ts_idx").on(table.hourTimestamp),
		// Composite index for aggregation queries by providerId
		index("mpm_history_hourly_ts_provider_idx").on(
			table.hourTimestamp,
			table.providerId,
		),
		// Composite index for aggregation queries by modelId
		index("mpm_history_hourly_ts_model_idx").on(
			table.hourTimestamp,
			table.modelId,
		),
		// Index for admin model detail queries (filter by model + time range)
		index("mpm_history_hourly_model_ts_idx").on(
			table.modelId,
			table.hourTimestamp,
		),
		// Covering index for the public provider stats aggregation
		// (filter by hourTimestamp range, group by providerId, sum metrics).
		// See model_provider_mapping_history_provider_stats_v3_idx for why this is
		// a new name rather than a rebuild in place.
		index("mpm_history_hourly_provider_stats_v4_idx").on(
			table.hourTimestamp,
			table.usedMode,
			table.providerId,
			table.logsCount,
			table.errorsCount,
			table.clientErrorsCount,
			table.cachedCount,
			table.totalTimeToFirstToken,
			table.timeToFirstTokenCount,
			table.totalOutputTokens,
			table.totalDuration,
		),
		// Partial covering index for the public provider stats aggregations
		// (filter by hourTimestamp range, group by providerId, sum metrics).
		// Nine in ten hourly rows belong to mappings that saw no traffic that
		// hour and contribute nothing to a sum, so the predicate keeps the index
		// to the rows that matter; readers add `logs_count > 0` so the planner
		// can pick it. Covers every column those readers sum, which the v4 index
		// no longer does, so they get an index-only scan again.
		index("mpm_history_hourly_active_provider_stats_v1_idx")
			.on(
				table.hourTimestamp,
				table.usedMode,
				table.providerId,
				table.logsCount,
				table.clientErrorsCount,
				table.gatewayErrorsCount,
				table.upstreamErrorsCount,
				table.cachedCount,
				table.totalTimeToFirstToken,
				table.timeToFirstTokenCount,
				table.totalTimeToFirstReasoningToken,
				table.timeToFirstReasoningTokenCount,
				table.totalOutputTokens,
				table.totalTokens,
				table.totalDuration,
			)
			.where(sql`logs_count > 0`),
		// Covering index for per-provider traffic series (admin carriers page):
		// provider first so each provider is one contiguous index-only range.
		index("mpm_history_hourly_provider_ts_active_idx")
			.on(
				table.providerId,
				table.hourTimestamp,
				table.modelProviderMappingId,
				table.logsCount,
				table.totalCost,
				table.clientErrorsCount,
				table.gatewayErrorsCount,
				table.upstreamErrorsCount,
			)
			.where(sql`logs_count > 0`),
	],
);

// Hourly rollup of model_history. Each row summarizes one hour by summing the
// 60 minute rows for a model.
export const modelHistoryHourly = snakeCase.table(
	"model_history_hourly",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		modelId: text().notNull(),
		usedMode: text({ enum: ["credits", "api-keys", "unknown"] })
			.notNull()
			.default("unknown"),
		// Unique timestamp key for one-hour intervals (rounded down to the hour)
		hourTimestamp: timestamp().notNull(),
		logsCount: integer().notNull().default(0),
		errorsCount: integer().notNull().default(0),
		clientErrorsCount: integer().notNull().default(0),
		gatewayErrorsCount: integer().notNull().default(0),
		upstreamErrorsCount: integer().notNull().default(0),
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		cachedCount: integer().notNull().default(0),
		// Token totals sum 60 minute rows, so a high-volume hour can exceed the
		// 32-bit integer range; use bigint to avoid overflow on the rollup.
		totalInputTokens: bigint({ mode: "number" }).notNull().default(0),
		totalOutputTokens: bigint({ mode: "number" }).notNull().default(0),
		totalTokens: bigint({ mode: "number" }).notNull().default(0),
		totalReasoningTokens: bigint({ mode: "number" }).notNull().default(0),
		totalCachedTokens: bigint({ mode: "number" }).notNull().default(0),
		totalCacheWriteTokens: bigint({ mode: "number" }).notNull().default(0),
		// Same for the latency totals, in milliseconds: about 600 requests in
		// flight for the whole hour pass the 32-bit range.
		totalDuration: bigint({ mode: "number" }).notNull().default(0),
		totalTimeToFirstToken: bigint({ mode: "number" }).notNull().default(0),
		totalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		// See model_provider_mapping_history: the denominator for the TTFT
		// average, counting only requests that produced a first-token sample.
		timeToFirstTokenCount: integer().notNull().default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		totalCost: real().notNull().default(0),
		// See model_provider_mapping_history: per-token-type slices of totalCost.
		totalInputCost: real().notNull().default(0),
		totalOutputCost: real().notNull().default(0),
		totalCachedInputCost: real().notNull().default(0),
		totalCacheWriteInputCost: real().notNull().default(0),
		// See model_provider_mapping_history: service-tier coverage counters.
		serviceTierExplicitCount: integer().notNull().default(0),
		serviceTierImplicitCount: integer().notNull().default(0),
		serviceTierServedCount: integer().notNull().default(0),
		serviceTierUnconfirmedCount: integer().notNull().default(0),
	},
	(table) => [
		// Unique constraint ensures one record per model-hour combination
		unique("model_history_model_hour_mode_unique").on(
			table.modelId,
			table.hourTimestamp,
			table.usedMode,
		),
		// Index for ORDER BY hourTimestamp DESC queries
		index("model_history_hourly_ts_idx").on(table.hourTimestamp),
		// Index for admin model history queries (filter by model + time range)
		index("model_history_hourly_model_ts_idx").on(
			table.modelId,
			table.hourTimestamp,
		),
		// Partial covering index for the public model rankings (tokens and
		// requests per model over a window). Restricted to rows with traffic for
		// the same reason as mpm_history_hourly_active_provider_stats_v1_idx.
		index("model_history_hourly_active_model_stats_v1_idx")
			.on(
				table.hourTimestamp,
				table.modelId,
				table.totalTokens,
				table.logsCount,
			)
			.where(sql`logs_count > 0`),
	],
);

// Hourly rollup of how routing decided which provider serves a model, derived
// from log.routingMetadata.selectionReason.
//
// The mapping history tables only record where traffic *landed*, so a mapping
// with the best score can look like it lost when in truth no election ever ran
// (the request pinned a provider, only one candidate survived filtering, a
// session was sticky, …). This table is that missing denominator: comparing
// `scored` request counts against the rest of the model's traffic is what
// distinguishes "the score was wrong" from "the score was never consulted".
export const routingElectionHourly = snakeCase.table(
	"routing_election_hourly",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// Start of the hour bucket
		hourTimestamp: timestamp().notNull(),
		modelId: text().notNull(),
		// Provider that ended up serving the request.
		providerId: text().notNull(),
		// One of ROUTING_SELECTION_REASONS; unrecognized values roll up to "unknown"
		// so a future gateway build can never expand this table's cardinality.
		selectionReason: text().notNull(),
		requestCount: integer().notNull().default(0),
		// How many candidate mappings the election chose between, summed over
		// requests. Divided by requestCount it gives the average candidate-set size,
		// which is how a collapsing candidate set shows up over time.
		candidateCount: integer().notNull().default(0),
		// Service-tier split for this (model, provider, selection reason) slice, so
		// the tier that caused a narrowing is visible next to its effect.
		serviceTierExplicitCount: integer().notNull().default(0),
		serviceTierImplicitCount: integer().notNull().default(0),
	},
	(table) => [
		unique().on(
			table.hourTimestamp,
			table.modelId,
			table.providerId,
			table.selectionReason,
		),
		// Admin routing analytics filters by model over a time range.
		index("routing_election_hourly_model_ts_idx").on(
			table.modelId,
			table.hourTimestamp,
		),
		index("routing_election_hourly_ts_idx").on(table.hourTimestamp),
	],
);

// Hourly rollup of provider mappings that were dropped from an election, and
// why, derived from log.routingMetadata.filteredProviders[].codes.
//
// `excludedCount / candidateCount` answers the question the score table cannot:
// for this mapping, what share of the requests it could have served was it not
// even eligible for, and which constraint was responsible.
export const routingExclusionHourly = snakeCase.table(
	"routing_exclusion_hourly",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// Start of the hour bucket
		hourTimestamp: timestamp().notNull(),
		modelId: text().notNull(),
		providerId: text().notNull(),
		// One of ROUTING_EXCLUSION_REASONS; unrecognized values roll up to "other".
		// No region column: recordFilteredProvider deliberately merges a provider's
		// regional variants into one entry, so per-region attribution would be
		// fabricated here.
		reason: text().notNull(),
		excludedCount: integer().notNull().default(0),
		// Requests where this mapping was in the candidate set before filtering —
		// the denominator for the exclusion rate. Recorded on every reason row for
		// the mapping, so read it with max() rather than sum() when grouping across
		// reasons.
		candidateCount: integer().notNull().default(0),
		// Requests where this mapping was dropped for ANY reason, counted once per
		// request. `excludedCount` counts reasons, and one request can fire several
		// on the same mapping, so summing reasons overstates how often the mapping
		// was actually unavailable — eligibility must be derived from this instead.
		// Like candidateCount it is repeated on every reason row, so read it with
		// max() when grouping across reasons.
		excludedDecisionCount: integer().notNull().default(0),
	},
	(table) => [
		unique().on(
			table.hourTimestamp,
			table.modelId,
			table.providerId,
			table.reason,
		),
		index("routing_exclusion_hourly_model_ts_idx").on(
			table.modelId,
			table.hourTimestamp,
		),
		// Cross-model "which constraint costs us the most routing freedom" queries.
		index("routing_exclusion_hourly_ts_reason_idx").on(
			table.hourTimestamp,
			table.reason,
		),
	],
);

// Sentinel category for the per-(org, project, hour) totals row.
export const CONTENT_FILTER_STATS_ALL_CATEGORY = "all";

// Whose verdict a content filter stats row counts: the classifier that decided
// the request, or a shadow classifier that scored it in the background and
// never blocked. Compare classifiers by grouping on classifier, not role.
// "fallback" counts requests a shadow verdict decided because the deciding
// classifier had none; the same verdict is in the "shadow" rows, so leave the
// fallback rows out when summing across roles.
export const contentFilterStatsRoles = [
	"deciding",
	"shadow",
	"fallback",
] as const;

// Hourly rollup of log.gatewayContentFilterEvaluation, so abuse rates can be
// read per organization without scanning `log`. The "all" category row carries
// the sampled/violation/blocked totals and classifier durations; category rows
// carry violationCount only. Dashboards read role = 'deciding' rows only.
export const contentFilterHourlyStats = snakeCase.table(
	"content_filter_hourly_stats",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		hourTimestamp: timestamp().notNull(),
		organizationId: text().notNull(),
		projectId: text().notNull(),
		category: text().notNull(),
		// Rows written before classifiers were selectable all ran on OpenAI.
		classifier: text().notNull().default("openai"),
		role: text({ enum: contentFilterStatsRoles }).notNull().default("deciding"),
		// Input the internal classifier read ("full" or "latest_turn"); empty for
		// other classifiers and for rows written before the scope was recorded.
		internalScope: text().notNull().default(""),
		sampledCount: integer().notNull().default(0),
		violationCount: integer().notNull().default(0),
		blockedCount: integer().notNull().default(0),
		// Over evaluations that recorded a duration; durationCount is the divisor.
		durationSumMs: bigint({ mode: "number" }).notNull().default(0),
		durationCount: integer().notNull().default(0),
		durationMaxMs: integer(),
	},
	(table) => [
		unique("content_filter_hourly_stats_bucket_unique").on(
			table.hourTimestamp,
			table.organizationId,
			table.projectId,
			table.category,
			table.classifier,
			table.role,
			table.internalScope,
		),
		index("content_filter_hourly_stats_org_ts_idx").on(
			table.organizationId,
			table.hourTimestamp,
		),
		index("content_filter_hourly_stats_ts_idx").on(table.hourTimestamp),
	],
);

// Hourly rollup of log.gatewayContentFilterEvaluation broken out by the model
// that served the request, so abuse can be attributed to a model or provider
// without scanning `log`. Mirrors contentFilterHourlyStats: the "all" category
// row carries the sampled/violation/blocked totals, category rows carry
// violationCount only. A request retried across providers is counted once per
// distinct (usedModel, usedProvider) it touched, so these rows can sum to more
// than the contentFilterHourlyStats totals.
export const contentFilterHourlyModelStats = snakeCase.table(
	"content_filter_hourly_model_stats",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		hourTimestamp: timestamp().notNull(),
		organizationId: text().notNull(),
		projectId: text().notNull(),
		usedModel: text().notNull(),
		usedProvider: text().notNull(),
		category: text().notNull(),
		// Rows written before classifiers were selectable all ran on OpenAI.
		classifier: text().notNull().default("openai"),
		role: text({ enum: contentFilterStatsRoles }).notNull().default("deciding"),
		// Same as contentFilterHourlyStats.internalScope.
		internalScope: text().notNull().default(""),
		sampledCount: integer().notNull().default(0),
		violationCount: integer().notNull().default(0),
		blockedCount: integer().notNull().default(0),
		// Over evaluations that recorded a duration; durationCount is the divisor.
		durationSumMs: bigint({ mode: "number" }).notNull().default(0),
		durationCount: integer().notNull().default(0),
		durationMaxMs: integer(),
	},
	(table) => [
		unique("content_filter_hourly_model_stats_bucket_unique").on(
			table.hourTimestamp,
			table.organizationId,
			table.projectId,
			table.usedModel,
			table.usedProvider,
			table.category,
			table.classifier,
			table.role,
			table.internalScope,
		),
		index("content_filter_hourly_model_stats_org_ts_idx").on(
			table.organizationId,
			table.hourTimestamp,
		),
		index("content_filter_hourly_model_stats_model_ts_idx").on(
			table.usedModel,
			table.hourTimestamp,
		),
		index("content_filter_hourly_model_stats_ts_idx").on(table.hourTimestamp),
	],
);

// Hourly rollup of log.gatewayContentFilterEvaluation broken out by the API key
// that sent the request, so violations can be traced to a key without scanning
// `log`. Same conventions as contentFilterHourlyStats (an "all" row with the
// totals, category rows with violationCount only), without durations. Every
// log row carries an apiKeyId (end-user sessions log their end-customer key),
// so these rows sum to the contentFilterHourlyStats totals.
export const contentFilterHourlyApiKeyStats = snakeCase.table(
	"content_filter_hourly_api_key_stats",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		hourTimestamp: timestamp().notNull(),
		organizationId: text().notNull(),
		projectId: text().notNull(),
		apiKeyId: text().notNull(),
		category: text().notNull(),
		classifier: text().notNull(),
		role: text({ enum: contentFilterStatsRoles }).notNull().default("deciding"),
		sampledCount: integer().notNull().default(0),
		violationCount: integer().notNull().default(0),
		blockedCount: integer().notNull().default(0),
	},
	(table) => [
		// Leads with hourTimestamp, so it also serves the per-hour replace.
		unique("content_filter_hourly_api_key_stats_bucket_unique").on(
			table.hourTimestamp,
			table.organizationId,
			table.projectId,
			table.apiKeyId,
			table.category,
			table.classifier,
			table.role,
		),
		index("content_filter_hourly_api_key_stats_org_ts_idx").on(
			table.organizationId,
			table.hourTimestamp,
		),
	],
);

// Hourly classifier latency from log.gatewayContentFilterEvaluation, platform
// wide, so the classifier's own speed can be read without scanning `log`. One
// row per classifier and, for the internal classifier, the scope it read
// (empty otherwise). The classifier columns exclude the image moderation
// delegated to OpenAI, which the image columns carry. Percentiles are per hour
// and do not combine across hours.
export const contentFilterHourlyLatencyStats = snakeCase.table(
	"content_filter_hourly_latency_stats",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		hourTimestamp: timestamp().notNull(),
		classifier: text().notNull(),
		internalScope: text().notNull().default(""),
		// Checks that recorded a classifier duration, failed ones included.
		checkCount: integer().notNull().default(0),
		failedCount: integer().notNull().default(0),
		classifierDurationSumMs: bigint({ mode: "number" }).notNull().default(0),
		classifierDurationMaxMs: integer(),
		classifierDurationP50Ms: integer("classifier_duration_p50_ms"),
		classifierDurationP95Ms: integer("classifier_duration_p95_ms"),
		classifierDurationP99Ms: integer("classifier_duration_p99_ms"),
		// Classify calls made; a long conversation is sent in chunks.
		classifierRequestSum: integer().notNull().default(0),
		// Over checks that delegated an image; imageCheckCount is the divisor.
		imageCheckCount: integer().notNull().default(0),
		imageDurationSumMs: bigint({ mode: "number" }).notNull().default(0),
		imageDurationMaxMs: integer(),
		imageDurationP95Ms: integer("image_duration_p95_ms"),
	},
	(table) => [
		unique("content_filter_hourly_latency_stats_bucket_unique").on(
			table.hourTimestamp,
			table.classifier,
			table.internalScope,
		),
	],
);

// Upper bounds of the content filter score histogram buckets. Bucket 0 holds
// scores <= 0.01, bucket i scores in (edges[i-1], edges[i]], and the last
// bucket scores above 0.95. Upper-inclusive like the gateway's `score >
// threshold` check, so the requests a threshold at an edge flags are exactly
// the buckets above it. Changing the edges invalidates stored histograms.
export const CONTENT_FILTER_SCORE_BUCKET_EDGES = [
	0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 0.9, 0.95,
] as const;

/** Histogram bucket of a moderation score; see CONTENT_FILTER_SCORE_BUCKET_EDGES. */
export function contentFilterScoreBucket(score: number): number {
	return CONTENT_FILTER_SCORE_BUCKET_EDGES.filter((edge) => edge < score)
		.length;
}

// Hourly per-category histogram of the moderation scores stored on
// log.gatewayContentFilterEvaluation.categoryScores, platform wide, so score
// thresholds can be tuned without scanning `log`. Every scored request counts
// once per category with its highest score, flagged or not. Split by tier
// level, since each level has its own threshold.
export const contentFilterHourlyScoreStats = snakeCase.table(
	"content_filter_hourly_score_stats",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		hourTimestamp: timestamp().notNull(),
		category: text().notNull(),
		classifier: text().notNull(),
		role: text({ enum: contentFilterStatsRoles }).notNull(),
		internalScope: text().notNull().default(""),
		// The evaluation's tier level, "strict" or "lenient".
		level: text().notNull(),
		// Request counts per bucket of CONTENT_FILTER_SCORE_BUCKET_EDGES.
		scoreBuckets: integer().array().notNull(),
	},
	(table) => [
		unique("content_filter_hourly_score_stats_bucket_unique").on(
			table.hourTimestamp,
			table.category,
			table.classifier,
			table.role,
			table.internalScope,
			table.level,
		),
	],
);

export const channelBot = snakeCase.table(
	"channel_bot",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		ownerId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		platform: text({ enum: ["slack", "discord"] }).notNull(),
		teamId: text().notNull(),
		channelId: text().notNull(),
		label: text().notNull(),
		encryptedWebhook: text().notNull(),
		alertProviderId: text(),
	},
	(t) => [
		uniqueIndex("channel_bot_destination").on(
			t.platform,
			t.teamId,
			t.channelId,
		),
		index("channel_bot_owner").on(t.ownerId),
	],
);

export const channelBotLink = snakeCase.table(
	"channel_bot_link",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		botId: text()
			.notNull()
			.references(() => channelBot.id, { onDelete: "cascade" }),
		actorId: text().notNull(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		apiKeyId: text()
			.notNull()
			.references(() => apiKey.id, { onDelete: "cascade" }),
		encryptedToken: text().notNull(),
	},
	(t) => [
		uniqueIndex("channel_bot_link_actor").on(t.botId, t.actorId),
		index("channel_bot_link_user").on(t.userId),
		index("channel_bot_link_key").on(t.apiKeyId),
	],
);

// Hourly rollup of the moderation errors stored on
// log.gatewayContentFilterEvaluation.moderationErrors, so failed moderation
// calls can be reviewed in the admin dashboard without reading the gateway's
// logs or scanning `log`. One row per (org, project, classifier, source, kind,
// status, code); an evaluation with several errors counts once per error.

export const contentFilterHourlyErrorStats = snakeCase.table(
	"content_filter_hourly_error_stats",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		hourTimestamp: timestamp().notNull(),
		organizationId: text().notNull(),
		projectId: text().notNull(),
		// The classifier that ran: the deciding one, or a shadow.
		classifier: text().notNull(),
		// The classifier whose call failed; differs from `classifier` when a
		// text-only classifier delegated an image to OpenAI.
		source: text().notNull(),
		kind: text().notNull(),
		inputType: text().notNull().default(""),
		status: integer().notNull().default(0),
		code: text().notNull().default(""),
		errorCount: integer().notNull().default(0),
		// Latest message and request in the hour, for drill-down.
		lastMessage: text().notNull().default(""),
		lastRequestId: text().notNull().default(""),
		lastSeenAt: timestamp().notNull(),
	},
	(table) => [
		unique("content_filter_hourly_error_stats_bucket_unique").on(
			table.hourTimestamp,
			table.organizationId,
			table.projectId,
			table.classifier,
			table.source,
			table.kind,
			table.inputType,
			table.status,
			table.code,
		),
		index("content_filter_hourly_error_stats_ts_idx").on(table.hourTimestamp),
		index("content_filter_hourly_error_stats_org_ts_idx").on(
			table.organizationId,
			table.hourTimestamp,
		),
	],
);

// Encrypted copy of a request the deciding content filter classifier flagged
// for `csam` or `sexual`, kept for trust & safety review and NCMEC reports
// independently of the organization's retention level. Never in `log`. The
// worker deletes a row once `expiresAt` passes: 90 days after it was flagged,
// or one year after it was reported. Ids are soft references so a legal hold
// survives organization, project or key deletion. Read only through the
// full-access admin API, which writes a platform audit entry per access.
export const contentFilterFlaggedPayload = snakeCase.table(
	"content_filter_flagged_payload",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		requestId: text().notNull(),
		organizationId: text().notNull(),
		projectId: text().notNull(),
		apiKeyId: text().notNull(),
		// Gateway endpoint family that ran the filter: chat, speech or videos.
		endpoint: text().notNull(),
		provider: text().notNull(),
		model: text(),
		// Prefixed "fallback:" when a fallback verdict flagged it; read it with
		// parsePayloadClassifier.
		classifier: text().notNull(),
		tier: integer().notNull(),
		level: text().notNull(),
		// "blocked" or "logged".
		action: text().notNull(),
		matchedGroups: jsonb().$type<string[]>().notNull(),
		matchedCategories: jsonb().$type<string[]>().notNull(),
		categoryScores: jsonb().$type<Record<string, number>>().notNull(),
		// Inputs ("text", "image") whose moderation matched, overall and per
		// matched category; null on rows written before they were recorded.
		matchedInputTypes: jsonb().$type<("text" | "image")[]>(),
		categoryInputTypes: jsonb().$type<Record<string, ("text" | "image")[]>>(),
		// AES-256-GCM over the FlaggedPayload JSON; see flagged-payload-crypto.
		payloadCiphertext: text().notNull(),
		payloadBytes: integer().notNull(),
		payloadTruncated: boolean().notNull().default(false),
		imageCount: integer().notNull().default(0),
		// SHA-256 and PDQ perceptual hash of each image, kept outside the
		// ciphertext so hash lists can be re-matched later; never content.
		imageHashes: jsonb().$type<FlaggedPayloadImageHash[]>(),
		// AES-256-GCM over the FlaggedPayloadImages JSON: the image bytes,
		// kept only when the request fired a minor signal.
		imagesCiphertext: text(),
		expiresAt: timestamp().notNull(),
		reportedAt: timestamp(),
		reportReference: text(),
		reportedByUserId: text(),
	},
	(table) => [
		index("content_filter_flagged_payload_org_created_at_idx").on(
			table.organizationId,
			table.createdAt,
		),
		index("content_filter_flagged_payload_created_at_idx").on(table.createdAt),
		index("content_filter_flagged_payload_expires_at_idx").on(table.expiresAt),
		index("content_filter_flagged_payload_request_id_idx").on(table.requestId),
	],
);

// Hashes of one image a request sent or generated, with "store image hashes"
// on, so hash lists can be matched against it later. Never content or a URL;
// nothing checks it when written. One row per image. The worker deletes rows
// 30 days after `createdAt`. Ids are soft references, like the flagged store.
export const imageHashRecord = snakeCase.table(
	"image_hash_record",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		requestId: text().notNull(),
		organizationId: text().notNull(),
		projectId: text().notNull(),
		apiKeyId: text().notNull(),
		// Gateway endpoint family: chat, videos or decisions.
		endpoint: text().notNull(),
		// "input" or "output" (generated).
		direction: text().notNull(),
		// "image" or "video". A video has no PDQ; its hashes are of the file.
		media: text().notNull().default("image"),
		// Position among the request's images (or videos), in message order.
		imageIndex: integer().notNull(),
		// SHA-256 and MD5 of the bytes; null without bytes (a remote image,
		// which is never fetched for this, unlike a remote video).
		sha256: text(),
		md5: text(),
		// Videos only.
		sha1: text(),
		// PDQ (64 hex digits) and its quality (0-100); null when not computed.
		pdq: text(),
		pdqQuality: integer(),
		// SHA-256 of a remote image's URL as sent.
		urlSha256: text(),
		mimeType: text(),
		bytes: integer(),
		// Why a hash is missing: "remote", "too_large", "skipped_busy",
		// "pdq_busy", "decode_failed" or "fetch_failed".
		skipped: text(),
	},
	(table) => [index("image_hash_record_created_at_idx").on(table.createdAt)],
);

export const childSafetyReviewCaseStatuses = [
	// Awaiting a reviewer; the organization may be suspended already.
	"open",
	// A reviewer confirmed it; the organization stays suspended.
	"suspended",
	"dismissed",
	// Suspended, then restored by a reviewer.
	"restored",
] as const;

export type ChildSafetyReviewCaseStatus =
	(typeof childSafetyReviewCaseStatuses)[number];

// Trust & safety review case for an organization with high-confidence
// child-safety hits. At most one open case per organization collects every new
// hit; a reviewer confirms (suspends) or dismisses it in the admin dashboard.
// Ids are soft references so the record survives organization deletion.
export const childSafetyReviewCase = snakeCase.table(
	"child_safety_review_case",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text().notNull(),
		status: text({ enum: childSafetyReviewCaseStatuses })
			.notNull()
			.default("open"),
		hitCount: integer().notNull().default(0),
		firstSeenAt: timestamp().notNull(),
		lastSeenAt: timestamp().notNull(),
		// Highest hit score and the request it came from.
		maxScore: real(),
		topRequestId: text(),
		// Suspended by the gateway before review (young, low-spend orgs).
		autoSuspended: boolean().notNull().default(false),
		suspendedAt: timestamp(),
		// Set by the worker once reviewers are alerted and, after a
		// suspension, once the owners are notified.
		reviewersAlertedAt: timestamp(),
		ownersNotifiedAt: timestamp(),
		resolvedAt: timestamp(),
		resolvedByUserId: text(),
		resolutionNote: text(),
	},
	(table) => [
		uniqueIndex("child_safety_review_case_open_org_idx")
			.on(table.organizationId)
			.where(sql`status = 'open'`),
		index("child_safety_review_case_status_last_seen_idx").on(
			table.status,
			table.lastSeenAt,
		),
	],
);

// One hit grouped into a review case. Ids are soft references, like the
// preserved payload (`content_filter_flagged_payload.request_id`) it points to.
export const childSafetyReviewHit = snakeCase.table(
	"child_safety_review_hit",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		caseId: text()
			.notNull()
			.references(() => childSafetyReviewCase.id, { onDelete: "cascade" }),
		organizationId: text().notNull(),
		// "content_filter", or another detector such as an upstream safety signal.
		source: text().notNull(),
		// What fired, e.g. "image_sexual_and_minors" or "minors_and_csam".
		trigger: text().notNull(),
		requestId: text().notNull(),
		projectId: text(),
		apiKeyId: text(),
		endpoint: text(),
		provider: text(),
		model: text(),
		score: real(),
		// Scores and inputs behind the hit; never content.
		details: jsonb().$type<Record<string, unknown>>(),
	},
	(table) => [
		index("child_safety_review_hit_case_created_at_idx").on(
			table.caseId,
			table.createdAt,
		),
	],
);

// Evidence behind a child-safety detection, most severe first. Hash matches are
// their own tiers and never mix with classifier or text counts.
export const childSafetyStatTiers = [
	// Known-CSAM list match: confirmed by the service, or a csam category.
	"hash_csam",
	// Any other list match.
	"hash_other",
	// A list hit the screening service reported but did not enforce.
	"hash_log_only",
	// An image or video classifier suspicion, no list match.
	"media_classifier",
	// A moderation classifier flag in the csam group, on text or on an image it
	// scored.
	"text",
] as const;

// Who supplied what was flagged: the customer's request, or a model's output.
export const childSafetyStatDirections = ["input", "output"] as const;

export type ChildSafetyStatDirection =
	(typeof childSafetyStatDirections)[number];

export type ChildSafetyStatTier = (typeof childSafetyStatTiers)[number];

export const childSafetyStatActions = [
	"blocked",
	"logged",
	"log_only",
] as const;

export type ChildSafetyStatAction = (typeof childSafetyStatActions)[number];

// Hourly count of child-safety detections by evidence tier, written by the
// gateway when it records a verdict. Content-free: ids, the tier and the
// screening service's own labels. The admin dashboard reads this, never `log`.
export const childSafetyHourlyStats = snakeCase.table(
	"child_safety_hourly_stats",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		hourTimestamp: timestamp().notNull(),
		organizationId: text().notNull(),
		tier: text({ enum: childSafetyStatTiers }).notNull(),
		// "image" or "video" for media tiers, "text" for text flags.
		media: text().notNull().default(""),
		direction: text({ enum: childSafetyStatDirections })
			.notNull()
			.default("input"),
		// Hash tiers: the category the service returned. Text tier: text_only,
		// image_attached, image_matched or output_generated.
		kind: text().notNull().default(""),
		// Hash tiers: the list label the service returned, verbatim.
		source: text().notNull().default(""),
		// Hash tiers: "exact" or "near".
		matchType: text().notNull().default(""),
		// The service confirmed the match as CSAM.
		confirmed: boolean().notNull().default(false),
		action: text({ enum: childSafetyStatActions }).notNull(),
		count: integer().notNull().default(0),
		// Rebuilt by the backfill script from stored cases and payloads; live
		// rows (false) are never overwritten by it.
		backfilled: boolean().notNull().default(false),
	},
	(table) => [
		unique("child_safety_hourly_stats_bucket_unique").on(
			table.hourTimestamp,
			table.organizationId,
			table.tier,
			table.media,
			table.direction,
			table.kind,
			table.source,
			table.matchType,
			table.confirmed,
			table.action,
		),
		index("child_safety_hourly_stats_org_ts_idx").on(
			table.organizationId,
			table.hourTimestamp,
		),
	],
);

// Audit Log - Enterprise feature for tracking all API actions
export const auditLogActions = [
	// Organization
	"organization.create",
	"organization.update",
	"organization.delete",
	"organization.block",
	"organization.unblock",
	"organization.manage",
	"organization.sso_auto_join.update",
	"organization.provider_access_update",
	"organization.api_key_lifetime.update",
	"organization.blood_gateway.update",
	// Project
	"project.create",
	"project.update",
	"project.delete",
	"project.budget_update",
	// Team
	"team_member.add",
	"team_member.update",
	"team_member.budget_update",
	"team_member.remove",
	"team_member.invite",
	"team_member.invite_accept",
	"team_member.invite_revoke",
	"team_member.auto_join",
	"team_member.auto_join_skipped",
	"team_member.iam_rule.create",
	"team_member.iam_rule.update",
	"team_member.iam_rule.delete",
	"organization_team.create",
	"organization_team.update",
	"organization_team.delete",
	"organization_team.member_assign",
	"organization_team.member_unassign",
	"organization_team.projects_update",
	"organization_team.budget_update",
	"organization_team.iam_rule.create",
	"organization_team.iam_rule.update",
	"organization_team.iam_rule.delete",
	// API Key
	"api_key.create",
	"api_key.roll",
	"api_key.update_status",
	"api_key.update_limit",
	"api_key.update_description",
	"api_key.delete",
	"api_key.iam_rule.create",
	"api_key.iam_rule.update",
	"api_key.iam_rule.delete",
	// Master Key
	"master_key.create",
	"master_key.update_status",
	"master_key.delete",
	// Provider Key
	"provider_key.create",
	"provider_key.update",
	"provider_key.delete",
	"provider_key.reorder",
	// Custom Model
	"custom_model.create",
	"custom_model.update",
	"custom_model.delete",
	"organization_skill.create",
	"organization_skill.update",
	"organization_skill.delete",
	// Shared coding-agent sessions
	"shared_sessions.update",
	"shared_sessions.delete",
	// Prompt management
	"prompt.create",
	"prompt.update",
	"prompt.delete",
	"prompt.version_create",
	"prompt.deploy",
	"prompt.label_delete",
	// Compliance alerts
	"notification_channel.update",
	"notification_channel.delete",
	"compliance_alert.watch_create",
	"compliance_alert.watch_delete",
	"compliance_alert.settings_update",
	"credit_alert.settings_update",
	// Data streams (SIEM forwarding and log export)
	"data_stream.create",
	"data_stream.update",
	"data_stream.delete",
	"data_stream.replay",
	"data_stream.settings_update",
	// Subscription
	"subscription.create",
	"subscription.cancel",
	"subscription.resume",
	"subscription.upgrade_yearly",
	// Payment
	"payment.method.set_default",
	"payment.method.delete",
	"payment.credit_topup",
	"payment.auto_topup.update",
	"payment.auto_topup.disable",
	"payment.self_refund",
	// Refund issued by an administrator on behalf of the customer.
	"payment.admin_refund",
	// Credits
	"credits.gift",
	"credits.manual_payment",
	// Enterprise license fees
	"enterprise_license_fee.create",
	"enterprise_license_fee.update",
	// Referral
	"referral_bonus.update",
	// Organization-scoped pricing and limits set by an administrator.
	"discount.create",
	"discount.update",
	"discount.delete",
	"rate_limit.create",
	"rate_limit.update",
	"rate_limit.delete",
	// Dev Plan
	"dev_plan.subscribe",
	"dev_plan.cancel",
	"dev_plan.resume",
	"dev_plan.change_tier",
	"dev_plan.cancel_downgrade",
	"dev_plan.update_settings",
	"dev_plan.update_billing_details",
	"dev_plan.rotate_api_key",
	"dev_plan.update_payment_method",
	"dev_plan.remove_payment_method",
	"dev_plan.release_card_fingerprint",
	"dev_plan.reset_pass_purchase",
	"dev_plan.reset_pass_redeem",
	// Free Reset Pass granted for a quarterly model-survey response.
	"dev_plan.reset_pass_reward",
	"dev_plan.reset_pass_gift",
	// Cancellation performed by an administrator on behalf of the subscriber.
	"dev_plan.admin_cancel",
	// Chat Plan
	"chat_plan.subscribe",
	"chat_plan.cancel",
	"chat_plan.resume",
	"chat_plan.change_tier",
	// SSO
	"sso_provider.create",
	"sso_provider.update",
	"sso_provider.delete",
	"sso_provider.verify_domain",
	"sso_role_mapping.create",
	"sso_role_mapping.delete",
	"sso_team_mapping.create",
	"sso_team_mapping.update",
	"sso_team_mapping.delete",
	"sso_default_projects.update",
	"sso.sign_in",
	// SCIM
	"scim_token.create",
	"scim_token.revoke",
	// SCIM directory sync (IdP-initiated)
	"scim.user.provision",
	"scim.user.provision_failed",
	"scim.user.update",
	"scim.user.activate",
	"scim.user.deactivate",
	"scim.user.deprovision",
	"scim.user.role_change",
	"scim.user.team_change",
	"scim.group.create",
	"scim.group.update",
	"scim.group.delete",
] as const;

export const auditLogResourceTypes = [
	"organization",
	"project",
	"team_member",
	"team_invite",
	"organization_team",
	"api_key",
	"master_key",
	"iam_rule",
	"provider_key",
	"custom_model",
	"prompt",
	"organization_skill",
	"shared_session",
	"notification_channel",
	"compliance_alert",
	"data_stream",
	"subscription",
	"payment_method",
	"payment",
	"transaction",
	"discount",
	"rate_limit",
	"dev_plan",
	"chat_plan",
	"sso_provider",
	"sso_role_mapping",
	"sso_team_mapping",
	"sso_default_project",
	"sso_session",
	"scim_token",
	"scim_user",
	"scim_group",
] as const;

export type AuditLogAction = (typeof auditLogActions)[number];
export type AuditLogResourceType = (typeof auditLogResourceTypes)[number];

export interface AuditLogMetadata {
	changes?: Record<string, { old: unknown; new: unknown }>;
	resourceName?: string;
	targetUserId?: string;
	targetUserEmail?: string;
	ipAddress?: string;
	userAgent?: string;
	[key: string]: unknown;
}

export const auditLog = snakeCase.table(
	"audit_log",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		action: text({ enum: auditLogActions }).notNull(),
		resourceType: text({ enum: auditLogResourceTypes }).notNull(),
		resourceId: text(),
		metadata: jsonb().$type<AuditLogMetadata>(),
	},
	(table) => [
		index("audit_log_organization_id_created_at_idx").on(
			table.organizationId,
			table.createdAt,
		),
		index("audit_log_user_id_idx").on(table.userId),
		index("audit_log_action_idx").on(table.action),
		index("audit_log_resource_type_idx").on(table.resourceType),
	],
);

export const dataStreamSources = ["audit_logs", "request_logs"] as const;
export type DataStreamSource = (typeof dataStreamSources)[number];

// Only HTTPS webhooks for now; further exporters are added one at a time.
export const dataStreamDestinations = ["webhook"] as const;
export type DataStreamDestination = (typeof dataStreamDestinations)[number];

/** Non-secret destination settings; secrets live encrypted in `secret`. */
export interface DataStreamConfig {
	url?: string;
}

// Continuous delivery of audit or request log metadata to an external HTTPS
// endpoint. Events never carry prompts, completions, or tool payloads. The
// worker advances the (createdAt, id) cursor after each delivered batch; a
// replay re-sends a bounded window on a separate cursor.
export const dataStream = snakeCase.table(
	"data_stream",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// Request-log streams may be narrowed to one project.
		projectId: text().references(() => project.id, { onDelete: "cascade" }),
		name: text().notNull(),
		source: text({ enum: dataStreamSources }).notNull(),
		destination: text({ enum: dataStreamDestinations }).notNull(),
		config: jsonb().$type<DataStreamConfig>().notNull().default({}),
		// Encrypted with the provider-key keyring (signing secret, bearer token).
		secret: text(),
		enabled: boolean().notNull().default(true),
		// Set when the worker paused the stream after repeated failures; cleared
		// when an admin resumes it.
		pausedReason: text(),
		// Strings keep Postgres' microseconds; a Date would truncate to
		// milliseconds and re-select the last delivered row.
		cursorCreatedAt: timestamp({ mode: "string" }).notNull().defaultNow(),
		cursorId: text().notNull().default(""),
		replayFrom: timestamp(),
		replayTo: timestamp(),
		replayCursorCreatedAt: timestamp({ mode: "string" }),
		replayCursorId: text(),
		deliveredCount: bigint({ mode: "number" }).notNull().default(0),
		lastDeliveredAt: timestamp(),
		lastError: text(),
		lastErrorAt: timestamp(),
		// Consecutive failed runs of any kind; drives the retry backoff and the
		// automatic pause.
		failureCount: integer().notNull().default(0),
		// Rejections (4xx) since the last accepted delivery; these pause the
		// stream much sooner because the destination will not accept the batch.
		rejectionCount: integer().notNull().default(0),
	},
	(table) => [
		index("data_stream_organization_id_idx").on(table.organizationId),
	],
);

export const platformAuditLogActions = [
	// Daily worker run that enables newly working models on a managed credential.
	"provider_key.models_synced",
	// The kinds of organizations a managed credential serves, set by an admin.
	"provider_key.audience_updated",
	// Trust & safety access to preserved content filter payloads.
	"content_filter_flagged_payload.list",
	"content_filter_flagged_payload.view",
	"content_filter_flagged_payload.view_image",
	"content_filter_flagged_payload.report",
	// Child-safety review cases: opened by the gateway, decided by reviewers.
	"child_safety_review.case_opened",
	"child_safety_review.auto_suspended",
	"child_safety_review.suspended",
	"child_safety_review.dismissed",
	"child_safety_review.restored",
	// An owner or admin of a suspended organization tried to create or take
	// over another one.
	"child_safety_review.evasion_blocked",
	// Trust & safety triage of public abuse reports.
	"abuse_report.list",
	"abuse_report.view",
	"abuse_report.update",
	// Legal hold placed or extended on an organization by a platform admin.
	"organization.legal_hold.extend",
	// Save of the content filter settings, standard or EU.
	"content_filter_settings.update",
	// Block lifted, or its customer-visible reason changed, by a platform admin.
	"organization.unblock",
	"organization.block_reason.update",
	// Master switch for forwarding organizations to the Blood gateway.
	"blood_gateway_settings.update",
	// Full bank account number of an Airside carrier shown to a platform admin.
	"airside_billing_details.reveal",
] as const;

export type PlatformAuditLogAction = (typeof platformAuditLogActions)[number];

/** Metadata of a `provider_key.models_synced` entry. */
export interface ProviderKeyModelSyncMetadata {
	provider: string;
	/** Models the run probed, i.e. live-testable ones not yet allowed. */
	probed: number;
	/** Models the sync leaves to an admin (e.g. video, rerank). */
	skipped: number;
	/** Models that passed and were appended to `allowedModels`. */
	added: string[];
	failed: { model: string; statusCode?: number; error?: string }[];
}

/** Metadata of a `provider_key.audience_updated` entry; null when unset. */
export interface ProviderKeyAudienceAuditMetadata {
	actorEmail: string;
	provider: string;
	old: ProviderKeyVariant[] | null;
	new: ProviderKeyVariant[] | null;
}

/** Metadata of a `content_filter_flagged_payload.*` entry. */
export interface FlaggedPayloadAuditMetadata {
	actorEmail: string;
	organizationId?: string;
	filters?: Record<string, string | number | boolean>;
	reportReference?: string;
	/** Legal hold end the report placed or kept on the organization. */
	legalHoldUntil?: string;
	/** Image viewed, by its position among the request's images. */
	imageIndex?: number;
}

/** Metadata of an `organization.legal_hold.extend` entry. */
export interface LegalHoldAuditMetadata {
	actorEmail: string;
	organizationId: string;
	previousLegalHoldUntil: string | null;
	legalHoldUntil: string;
	reason: string;
}

/** Metadata of an `organization.unblock` or `organization.block_reason.update` entry. */
export interface OrganizationBlockAuditMetadata {
	actorEmail: string;
	organizationId: string;
	/** The block records it lifted or changed. */
	blockIds: string[];
	organizationIds: string[];
	restoredUserIds?: string[];
	/** Those the admin picked because no open block accounted for them. */
	pickedUserIds?: string[];
	/** Kept deactivated: another blocked organization holds them. */
	heldUserIds?: string[];
	comment?: string;
	previousReason?: string | null;
	reason?: string;
}

/** Metadata of a `child_safety_review.*` entry. */
export interface ChildSafetyReviewAuditMetadata {
	organizationId: string;
	/** Absent when the gateway acted. */
	actorEmail?: string;
	trigger?: string;
	requestId?: string;
	score?: number | null;
	note?: string;
	/** `evasion_blocked`: what was refused, and the organization it targeted. */
	attempt?: string;
	targetOrganizationId?: string;
}

/** Metadata of an `abuse_report.*` entry. */
export interface AbuseReportAuditMetadata {
	actorEmail: string;
	filters?: Record<string, string | number | boolean>;
	status?: AbuseReportStatus;
	notesChanged?: boolean;
}

/** Metadata of a `content_filter_settings.update` entry. */
export interface ContentFilterSettingsAuditMetadata {
	actorEmail: string;
	/** Settings whose value changed, provider lists aside. */
	changes: Record<string, { old: unknown; new: unknown }>;
	/** Provider lists that changed: the whole list before and after, and the difference. */
	providers: Record<
		string,
		{ old: string[]; new: string[]; added: string[]; removed: string[] }
	>;
}

/** Metadata of a `blood_gateway_settings.update` entry. */
export interface BloodGatewaySettingsAuditMetadata {
	actorEmail: string;
	enabled: boolean;
}

/** Metadata of an `airside_billing_details.reveal` entry. Never bank data. */
export interface AirsideBillingDetailsAuditMetadata {
	actorEmail: string;
	providerCompanyId: string;
}

/**
 * Platform-wide counterpart of `audit_log` for resources no organization owns,
 * such as managed provider credentials.
 */
export const platformAuditLog = snakeCase.table(
	"platform_audit_log",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// NULL when the system (worker) performed the action.
		userId: text().references(() => user.id, { onDelete: "set null" }),
		action: text({ enum: platformAuditLogActions }).notNull(),
		resourceType: text().notNull(),
		resourceId: text(),
		metadata: jsonb().$type<
			| ProviderKeyModelSyncMetadata
			| ProviderKeyAudienceAuditMetadata
			| FlaggedPayloadAuditMetadata
			| LegalHoldAuditMetadata
			| OrganizationBlockAuditMetadata
			| ChildSafetyReviewAuditMetadata
			| AbuseReportAuditMetadata
			| ContentFilterSettingsAuditMetadata
			| BloodGatewaySettingsAuditMetadata
			| AirsideBillingDetailsAuditMetadata
		>(),
	},
	(table) => [
		index("platform_audit_log_resource_idx").on(
			table.resourceType,
			table.resourceId,
			table.createdAt,
		),
		index("platform_audit_log_created_at_idx").on(table.createdAt),
	],
);

// Guardrails - Enterprise feature for content safety

export type GuardrailAction = "block" | "redact" | "warn" | "allow";

/** Entities the deterministic sensitive-data detectors recognise. */
export const piiEntities = [
	"email",
	"phone",
	"credit_card",
	"iban",
	"ssn",
	"ip_address",
	"passport",
	"drivers_license",
] as const;

export type PiiEntity = (typeof piiEntities)[number];

/** Score above which a classifier answer counts as a match. */
export const defaultGuardrailClassifierThreshold = 0.8;

export interface SystemRuleConfig {
	enabled: boolean;
	action: GuardrailAction;
	/**
	 * Also score the request with the ML classifier (Jev). Billed to the
	 * organization as a separate decision request. Used by the injection and
	 * jailbreak rules; harmful content always uses the classifier.
	 */
	classifier?: boolean;
	/** Classifier score threshold, 0–1. */
	threshold?: number;
	/** PII rule only: entities to detect. Unset means all. */
	entities?: PiiEntity[];
}

export interface SystemRulesConfig {
	prompt_injection: SystemRuleConfig;
	jailbreak: SystemRuleConfig;
	pii_detection: SystemRuleConfig;
	secrets: SystemRuleConfig;
	file_types: SystemRuleConfig;
	document_leakage: SystemRuleConfig;
	harmful_content: SystemRuleConfig;
}

export const defaultSystemRulesConfig: SystemRulesConfig = {
	prompt_injection: { enabled: true, action: "block", classifier: false },
	jailbreak: { enabled: true, action: "block", classifier: false },
	pii_detection: { enabled: true, action: "redact" },
	secrets: { enabled: true, action: "block" },
	file_types: { enabled: true, action: "block" },
	document_leakage: { enabled: false, action: "warn" },
	harmful_content: { enabled: false, action: "block", classifier: true },
};

/**
 * Stored configs predate later rules, so missing rules take their defaults.
 */
export function withDefaultSystemRules(
	systemRules: Partial<SystemRulesConfig> | null | undefined,
): SystemRulesConfig {
	const merged = { ...defaultSystemRulesConfig };
	for (const key of Object.keys(merged) as (keyof SystemRulesConfig)[]) {
		const stored = systemRules?.[key];
		if (stored) {
			merged[key] = { ...defaultSystemRulesConfig[key], ...stored };
		}
	}
	return merged;
}

/**
 * MIME types (`image/png`, `image/*`) or file extensions (`pdf`).
 */
/**
 * Decision model guardrail classifier rules run on. Stored per config so a
 * new default never shifts thresholds tuned against an older model.
 */
export const defaultGuardrailClassifierModel = "jev-1.14.0";

export const defaultAllowedFileTypes = [
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
];

export const guardrailActionsTaken = ["blocked", "redacted", "warned"] as const;

export type GuardrailActionTaken = (typeof guardrailActionsTaken)[number];

export const customRuleTypes = [
	"blocked_terms",
	"custom_regex",
	"topic_restriction",
	"sensitive_data",
	"classifier",
] as const;

export type CustomRuleType = (typeof customRuleTypes)[number];

export interface BlockedTermsRuleConfig {
	type: "blocked_terms";
	terms: string[];
	matchType: "exact" | "contains" | "regex";
	caseSensitive: boolean;
}

export interface CustomRegexRuleConfig {
	type: "custom_regex";
	pattern: string;
}

export interface TopicRestrictionRuleConfig {
	type: "topic_restriction";
	blockedTopics: string[];
	/** Classifier only: anything outside these topics is a violation. */
	allowedTopics?: string[];
	/** Judge topics with the ML classifier instead of keyword lists. */
	classifier?: boolean;
	threshold?: number;
}

/** Deterministic detection of selected entities, e.g. email addresses. */
export interface SensitiveDataRuleConfig {
	type: "sensitive_data";
	entities: PiiEntity[];
}

/** A yes/no question answered by the ML classifier (Jev). */
export interface ClassifierRuleConfig {
	type: "classifier";
	/** What to detect, e.g. "The text asks for legal advice." */
	instructions: string;
	threshold?: number;
}

export type CustomRuleConfig =
	| BlockedTermsRuleConfig
	| CustomRegexRuleConfig
	| TopicRestrictionRuleConfig
	| SensitiveDataRuleConfig
	| ClassifierRuleConfig;

// Guardrails are configured per organization (`project_id IS NULL`) and,
// optionally, per project. A project row with `inherit_organization: false`
// fully replaces the organization config and its custom rules for that project.
export const guardrailConfig = snakeCase.table(
	"guardrail_config",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text("project_id").references(() => project.id, {
			onDelete: "cascade",
		}),
		inheritOrganization: boolean("inherit_organization")
			.default(true)
			.notNull(),
		enabled: boolean().default(true).notNull(),
		systemRules: jsonb("system_rules")
			.$type<SystemRulesConfig>()
			.default(defaultSystemRulesConfig),
		maxFileSizeMb: integer("max_file_size_mb").default(10).notNull(),
		allowedFileTypes: text("allowed_file_types")
			.array()
			.default(defaultAllowedFileTypes)
			.notNull(),
		piiAction: text("pii_action").$type<GuardrailAction>().default("redact"),
		classifierModel: text("classifier_model")
			.default(defaultGuardrailClassifierModel)
			.notNull(),
		createdAt: timestamp("created_at").notNull().defaultNow(),
		updatedAt: timestamp("updated_at")
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("guardrail_config_organization_id_idx").on(table.organizationId),
		uniqueIndex("guardrail_config_organization_id_unique")
			.on(table.organizationId)
			.where(sql`${table.projectId} IS NULL`),
		uniqueIndex("guardrail_config_project_id_unique")
			.on(table.projectId)
			.where(sql`${table.projectId} IS NOT NULL`),
	],
);

export const guardrailRule = snakeCase.table(
	"guardrail_rule",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text("project_id").references(() => project.id, {
			onDelete: "cascade",
		}),
		name: text().notNull(),
		type: text({ enum: customRuleTypes }).notNull(),
		config: jsonb().$type<CustomRuleConfig>().notNull(),
		priority: integer().default(100).notNull(),
		enabled: boolean().default(true).notNull(),
		action: text().$type<GuardrailAction>().default("block").notNull(),
		createdAt: timestamp("created_at").notNull().defaultNow(),
		updatedAt: timestamp("updated_at")
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("guardrail_rule_organization_id_idx").on(table.organizationId),
		index("guardrail_rule_project_id_idx").on(table.projectId),
		index("guardrail_rule_priority_idx").on(table.priority),
	],
);

export const guardrailViolation = snakeCase.table(
	"guardrail_violation",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		logId: text("log_id"),
		ruleId: text("rule_id").notNull(),
		ruleName: text("rule_name").notNull(),
		category: text().notNull(),
		actionTaken: text("action_taken", {
			enum: guardrailActionsTaken,
		}).notNull(),
		matchedPattern: text("matched_pattern"),
		matchedContent: text("matched_content"),
		contentHash: text("content_hash"),
		apiKeyId: text("api_key_id"),
		model: text(),
		createdAt: timestamp("created_at").notNull().defaultNow(),
	},
	(table) => [
		index("guardrail_violation_org_created_idx").on(
			table.organizationId,
			table.createdAt,
		),
		index("guardrail_violation_rule_created_idx").on(
			table.ruleId,
			table.createdAt,
		),
	],
);

export interface RoutingWeightsConfig {
	price?: number;
	imagePrice?: number;
	uptime?: number;
	throughput?: number;
	latency?: number;
	cache?: number;
}

export interface RoutingThresholdsConfig {
	cachePromptTokens?: number;
	cacheHitRate?: number;
	cacheOutputRatio?: number;
	uptimePenalty?: number;
	defaultUptime?: number;
	defaultLatency?: number;
	defaultThroughput?: number;
	explorationRate?: number;
}

export interface RoutingRetryConfig {
	maxRetries?: number;
	lowUptimeFallbackThreshold?: number;
}

export interface RoutingTimeoutsConfig {
	gatewayMs?: number;
	streamingMs?: number;
	plainMs?: number;
}

export interface RoutingHistoryConfig {
	windowMinutes?: number;
	tier1Minutes?: number;
	tier2Minutes?: number;
	tier1Weight?: number;
	tier2Weight?: number;
	tier3Weight?: number;
}

export interface RoutingStickyConfig {
	enabled?: boolean;
	ttlSeconds?: number;
	uptimeThreshold?: number;
	scoreMargin?: number;
}

export interface RoutingSessionConfig {
	enabled?: boolean;
}

export type ProviderPriorityOverrides = Record<string, number>;

export const routingConfig = snakeCase.table(
	"routing_config",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" })
			.unique(),
		enabled: boolean().default(false).notNull(),
		weights: jsonb().$type<RoutingWeightsConfig>(),
		thresholds: jsonb().$type<RoutingThresholdsConfig>(),
		retry: jsonb().$type<RoutingRetryConfig>(),
		timeouts: jsonb().$type<RoutingTimeoutsConfig>(),
		history: jsonb().$type<RoutingHistoryConfig>(),
		sticky: jsonb().$type<RoutingStickyConfig>(),
		session: jsonb().$type<RoutingSessionConfig>(),
		providerPriorities: jsonb(
			"provider_priorities",
		).$type<ProviderPriorityOverrides>(),
		createdAt: timestamp("created_at").notNull().defaultNow(),
		updatedAt: timestamp("updated_at")
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [index("routing_config_project_id_idx").on(table.projectId)],
);

// Dynamic routes - named, versioned routing flows invoked via the reserved
// "dynamic/<name>" model-string prefix. The draft graph is mutable; publishing
// snapshots it into an immutable dynamicRouteVersion row and re-points
// publishedVersionId, so rollback is just re-pointing to a prior version.
export const dynamicRoute = snakeCase.table(
	"dynamic_route",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		name: text().notNull(),
		description: text(),
		enabled: boolean().default(true).notNull(),
		draftGraph: jsonb("draft_graph").$type<DynamicRouteGraph>(),
		publishedVersionId: text("published_version_id").references(
			(): AnyPgColumn => dynamicRouteVersion.id,
			{ onDelete: "set null" },
		),
		createdAt: timestamp("created_at").notNull().defaultNow(),
		updatedAt: timestamp("updated_at")
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		unique("dynamic_route_project_id_name_idx").on(table.projectId, table.name),
		index("dynamic_route_project_id_idx").on(table.projectId),
	],
);

export const dynamicRouteVersion = snakeCase.table(
	"dynamic_route_version",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		routeId: text("route_id")
			.notNull()
			.references(() => dynamicRoute.id, { onDelete: "cascade" }),
		version: integer().notNull(),
		graph: jsonb().$type<DynamicRouteGraph>().notNull(),
		createdBy: text("created_by").references(() => user.id, {
			onDelete: "set null",
		}),
		createdAt: timestamp("created_at").notNull().defaultNow(),
	},
	(table) => [
		unique("dynamic_route_version_route_id_version_idx").on(
			table.routeId,
			table.version,
		),
		index("dynamic_route_version_route_id_idx").on(table.routeId),
	],
);

/** Flat fees a discount can be told to leave at full price; tokens are always discounted. */
export const DISCOUNT_EXCLUDABLE_COST_TYPES = ["web_search"] as const;
export type DiscountExcludableCostType =
	(typeof DISCOUNT_EXCLUDABLE_COST_TYPES)[number];

// Discount - Admin-configurable discounts for providers/models
// Can be global (organizationId = null) or org-specific
export const discount = snakeCase.table(
	"discount",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// Scope: null = global discount, otherwise org-specific
		organizationId: text().references(() => organization.id, {
			onDelete: "cascade",
		}),
		// Target: provider-only, model-only, or both
		// null provider = applies to all providers
		provider: text(),
		// null model = applies to all models (of provider if specified)
		model: text(),
		// Discount value (0-1, where 0.3 = 30% off, user pays 70%)
		discountPercent: decimal().notNull(),
		// Cost types billed at full price; empty = discount applies to everything
		excludedCostTypes: text()
			.$type<DiscountExcludableCostType>()
			.array()
			.notNull()
			.default([]),
		// Optional metadata
		reason: text(),
		expiresAt: timestamp(),
	},
	(table) => [
		// Unique constraint: one discount per org+provider+model combo
		// Using COALESCE to handle nulls in unique constraint
		unique("discount_org_provider_model_unique").on(
			table.organizationId,
			table.provider,
			table.model,
		),
		index("discount_organization_id_idx").on(table.organizationId),
		index("discount_provider_idx").on(table.provider),
		index("discount_model_idx").on(table.model),
	],
);

// Routing Score Multiplier - Internal provider/model routing preference
export const routingScoreMultiplier = snakeCase.table(
	"routing_score_multiplier",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		provider: text(),
		model: text(),
		// Signed adjustment: -0.2 routes as 0.8x price, +0.2 as 1.2x price
		scoreMultiplier: decimal().notNull(),
		reason: text(),
		expiresAt: timestamp(),
	},
	(table) => [
		unique("routing_score_multiplier_provider_model_unique").on(
			table.provider,
			table.model,
		),
		index("routing_score_multiplier_provider_idx").on(table.provider),
		index("routing_score_multiplier_model_idx").on(table.model),
	],
);

// Rate Limit - Admin-configurable provider/model caps
// Can be global (organizationId = null) or org-specific
export const rateLimit = snakeCase.table(
	"rate_limit",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// Scope: null = global rate limit, otherwise org-specific
		organizationId: text().references(() => organization.id, {
			onDelete: "cascade",
		}),
		// Target: provider-only, model-only, or both
		// null provider = applies to all providers
		provider: text(),
		// null model = applies to all models (of provider if specified)
		model: text(),
		// Maximum requests per minute
		maxRpm: integer(),
		// Maximum requests per day
		maxRpd: integer(),
		// Maximum tokens (prompt + completion) per minute
		maxTpm: integer(),
		// Maximum tokens (prompt + completion) per day
		maxTpd: integer(),
		// How the counter is bucketed across orgs (only meaningful for global rows):
		// "per_org" = each org gets its own counter (default), "global" = single shared counter
		enforcement: text({ enum: ["per_org", "global"] })
			.notNull()
			.default("per_org"),
		// "soft" keeps a session already pinned to the capped provider on it;
		// "lax" also allows explicitly requested providers past the cap.
		mode: text({ enum: ["strict", "soft", "lax"] })
			.notNull()
			.default("strict"),
		// Optional metadata
		reason: text(),
	},
	(table) => [
		// One row per org/provider/model/window, so a target can carry request
		// and token caps with their own enforcement and mode. Coalesce nulls to
		// sentinels so Postgres treats them as equal.
		uniqueIndex("rate_limit_org_provider_model_unique").using(
			"btree",
			sql`coalesce(${table.organizationId}, '__global__')`,
			sql`coalesce(${table.provider}, '__all_providers__')`,
			sql`coalesce(${table.model}, '__all_models__')`,
			sql`(case when ${table.maxRpm} is not null then 'rpm' when ${table.maxRpd} is not null then 'rpd' when ${table.maxTpm} is not null then 'tpm' when ${table.maxTpd} is not null then 'tpd' end)`,
		),
		index("rate_limit_organization_id_idx").on(table.organizationId),
		index("rate_limit_provider_idx").on(table.provider),
		index("rate_limit_model_idx").on(table.model),
	],
);

// Matchers for expected upstream errors. The unstable-mappings admin
// dashboard treats errors matching any of these as non-errors so known-benign
// upstream failures don't drown out real instability. A matcher targets a
// case-insensitive substring of the error details, an upstream status code, or
// both (both must match).
export const ignoredErrorMatcher = snakeCase.table(
	"ignored_error_matcher",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// Case-insensitive substring matched against the serialized error details.
		pattern: text(),
		// Upstream HTTP status code from the error details.
		statusCode: integer(),
	},
	(table) => [
		// One row per pattern/status combination. Coalesce nulls to sentinels so
		// Postgres treats them as equal.
		uniqueIndex("ignored_error_matcher_pattern_status_code_unique").using(
			"btree",
			sql`coalesce(${table.pattern}, '')`,
			sql`coalesce(${table.statusCode}, -1)`,
		),
		check(
			"ignored_error_matcher_target_check",
			sql`${table.pattern} IS NOT NULL OR ${table.statusCode} IS NOT NULL`,
		),
	],
);

// ===== Airside (self-serve provider portal) =====

// A company operating one or more catalogue providers ("carriers"). Kept
// separate from `organization`: provider companies are gateway suppliers, not
// gateway customers, and must never gain billing/plan semantics.
export const providerCompany = snakeCase.table("provider_company", {
	id: text().primaryKey().notNull().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	name: text().notNull(),
	website: text(),
	// The token a company publishes as a TXT record to prove a domain; see
	// `providerCompanyDomain`.
	websiteVerificationToken: text(),
	// One-time listing fee. Claims are gated on "paid" whenever the Stripe
	// price id is configured; self-hosted installs without it skip the gate.
	paymentStatus: text({ enum: ["unpaid", "paid"] })
		.notNull()
		.default("unpaid"),
	stripeCheckoutSessionId: text(),
	paidAt: timestamp(),
	// Set when the fee was waived with a listing invite code instead of paid
	// through Stripe — `paymentStatus` still flips to "paid" so every gate
	// keeps working, and this records which code cleared it.
	listingInviteCode: text(),
	// Acceptance of the Airside Terms of Use (/legal/terms) and Privacy Notice
	// (/legal/privacy).
	termsAcceptedAt: timestamp(),
	termsAcceptedBy: text().references(() => user.id, { onDelete: "set null" }),
});

// Money received for provider listing fees. Neither payer is an
// `organization`, so these stay out of `transaction`. One row per paid Stripe
// checkout session, so a duplicate charge awaiting refund is still counted.
export const providerListingPayment = snakeCase.table(
	"provider_listing_payment",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// `airside`: the carrier listing fee. `listing_request`: the fee on the
		// retired public listing-request form.
		source: text({ enum: ["airside", "listing_request"] }).notNull(),
		providerCompanyId: text().references(() => providerCompany.id, {
			onDelete: "set null",
		}),
		providerListingRequestId: text().references(
			() => providerListingRequest.id,
			{ onDelete: "set null" },
		),
		amount: decimal().notNull(),
		// Cumulative amount sent back to the payer.
		refundedAmount: decimal().notNull().default("0"),
		currency: text().notNull().default("USD"),
		stripeCheckoutSessionId: text().notNull(),
		stripePaymentIntentId: text(),
		paidAt: timestamp().notNull(),
	},
	(table) => [
		uniqueIndex("provider_listing_payment_checkout_session_unique").on(
			table.stripeCheckoutSessionId,
		),
		index("provider_listing_payment_payment_intent_idx").on(
			table.stripePaymentIntentId,
		),
		index("provider_listing_payment_paid_at_idx").on(table.paidAt),
	],
);

// Domains a company has proven, and how. A verified `dns` row counts alongside
// the verified email domain when matching carrier claims, so a company can
// host its API on a domain unrelated to its staff mail; the TXT token is the
// company's `websiteVerificationToken`. An `email` row only records that a
// claim was matched on the claimer's email domain: that proof belongs to the
// person, so it never grants the company claim rights.
export const providerCompanyDomain = snakeCase.table(
	"provider_company_domain",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		// Registrable domain, lowercase.
		domain: text().notNull(),
		verificationMethod: text({ enum: ["dns", "email"] })
			.notNull()
			.default("dns"),
		// Null until the TXT record resolved.
		verifiedAt: timestamp(),
	},
	(table) => [
		uniqueIndex("provider_company_domain_company_domain_method_uidx").on(
			table.providerCompanyId,
			table.domain,
			table.verificationMethod,
		),
	],
);

export const providerCompanyMember = snakeCase.table(
	"provider_company_member",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		role: text({ enum: ["owner", "member"] })
			.notNull()
			.default("owner"),
	},
	(table) => [
		uniqueIndex("provider_company_member_company_user_uidx").on(
			table.providerCompanyId,
			table.userId,
		),
		index("provider_company_member_user_idx").on(table.userId),
	],
);

// Where we pay an Airside carrier (USD). Owned by the company, so it survives an
// ownership transfer. `accountNumberCiphertext` holds the account number or
// IBAN, encrypted in apps/api/src/lib/airside-billing-details.ts.
export const providerCompanyBillingDetails = snakeCase.table(
	"provider_company_billing_details",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		updatedBy: text().references(() => user.id, { onDelete: "set null" }),
		legalName: text().notNull(),
		addressLine1: text().notNull(),
		addressLine2: text(),
		city: text().notNull(),
		state: text(),
		postalCode: text(),
		// ISO 3166-1 alpha-2.
		country: text().notNull(),
		paymentMethod: text({ enum: ["ach", "wire"] }).notNull(),
		bankLocation: text({ enum: ["us", "international"] }).notNull(),
		accountHolderName: text().notNull(),
		bankName: text().notNull(),
		// ACH only.
		accountType: text({ enum: ["checking", "savings"] }),
		// US banks.
		routingNumber: text(),
		// Non-US banks.
		swiftBic: text(),
		bankAddress: text(),
		intermediaryBankName: text(),
		intermediarySwiftBic: text(),
		accountNumberKind: text({ enum: ["account_number", "iban"] }).notNull(),
		accountNumberCiphertext: text().notNull(),
		accountNumberLast4: text().notNull(),
	},
	(table) => [
		uniqueIndex("provider_company_billing_details_company_uidx").on(
			table.providerCompanyId,
		),
	],
);

// Keys of the public Airside API (/v1/airside). A key acts for its creator and
// only while they own the company; revoking is permanent and keeps the row, so
// `providerCompanyApiWrite` keeps pointing at it.
export const providerCompanyApiKey = snakeCase.table(
	"provider_company_api_key",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		name: text().notNull(),
		tokenHash: text().notNull().unique(),
		tokenMasked: text().notNull(),
		access: text({ enum: ["read", "read_write"] })
			.notNull()
			.default("read"),
		expiresAt: timestamp(),
		lastUsedAt: timestamp(),
		createdBy: text().references(() => user.id, { onDelete: "set null" }),
		revokedAt: timestamp(),
		revokedBy: text().references(() => user.id, { onDelete: "set null" }),
	},
	(table) => [
		index("provider_company_api_key_company_idx").on(table.providerCompanyId),
	],
);

export type AirsideApiWriteChanges = Record<
	string,
	{ old?: unknown; new?: unknown }
>;

// One row per write through the public Airside API, refused ones included. It
// is inserted before the write runs and settled after it, so an interrupted
// write stays visible with a null `statusCode`. Never holds a key or a body.
export const providerCompanyApiWrite = snakeCase.table(
	"provider_company_api_write",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		apiKeyId: text().references(() => providerCompanyApiKey.id, {
			onDelete: "set null",
		}),
		// Whom the key acted for: its creator.
		userId: text().references(() => user.id, { onDelete: "set null" }),
		requestId: text().notNull(),
		// The operation, e.g. "models.price_filings.create".
		action: text().notNull(),
		// The listing, provider or preflight the write was about.
		resourceId: text(),
		// The `providerPriceFiling` or `providerRoutingFiling` it filed, if any.
		filingId: text(),
		changes: jsonb().$type<AirsideApiWriteChanges>(),
		statusCode: integer(),
	},
	(table) => [
		index("provider_company_api_write_company_created_idx").on(
			table.providerCompanyId,
			table.createdAt,
		),
	],
);

// Listing invite codes waive the Airside listing fee for providers we already
// work with. Admins generate them in the admin dashboard; a company redeems
// one instead of paying through Stripe.
export const airsideInviteCode = snakeCase.table(
	"airside_invite_code",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// Canonical uppercase form (AIR-XXXX-XXXX); redemption normalizes input.
		code: text().notNull(),
		// Who the code was minted for — free-form, shown only to admins.
		note: text(),
		maxUses: integer().notNull().default(1),
		usedCount: integer().notNull().default(0),
		createdBy: text().references(() => user.id, { onDelete: "set null" }),
		revokedAt: timestamp(),
	},
	(table) => [uniqueIndex("airside_invite_code_code_uidx").on(table.code)],
);

// A crew invite: an owner invites a teammate by email. Without an account whose
// email is confirmed, the row waits; the invitee is attached as a member the
// first time they open the portal with that email confirmed.
export const providerCompanyInvite = snakeCase.table(
	"provider_company_invite",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		email: text().notNull(),
		invitedBy: text().references(() => user.id, { onDelete: "set null" }),
		status: text({ enum: ["pending", "accepted"] })
			.notNull()
			.default("pending"),
		acceptedAt: timestamp(),
	},
	(table) => [
		uniqueIndex("provider_company_invite_pending_uidx")
			.on(table.providerCompanyId, table.email)
			.where(sql`status = 'pending'`),
		index("provider_company_invite_email_idx").on(table.email),
	],
);

// A claim of a catalogue provider id by a provider company. Claims can only
// be filed when the claimer's verified email domain matches the provider's
// API endpoint (or website) registrable domain, and only become operational
// once an admin approves them. `providerId` deliberately has no FK — the
// catalogue is code-defined in packages/models.
export const providerClaim = snakeCase.table(
	"provider_claim",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		providerId: text().notNull(),
		// "catalogue" claims an existing catalogue provider; "custom" registers
		// a brand-new provider whose OpenAI-compatible endpoint lives on the
		// registrant's email domain. Custom carriers only exist in the DB.
		kind: text({ enum: ["catalogue", "custom"] })
			.notNull()
			.default("catalogue"),
		// The registrable email domain that satisfied the match, lowercase.
		matchedDomain: text().notNull(),
		// Submitted display name; active claims hold the approved override.
		customName: text(),
		// Custom carriers only: domain-matched API base URL and blurb.
		customBaseUrl: text(),
		customDescription: text(),
		// Carrier branding, uploaded at claim time as size-capped data URLs and
		// surfaced on the public catalogue pages.
		logoUrl: text(),
		iconUrl: text(),
		// Branding edits on an active claim wait here for admin approval.
		// null = nothing pending; a null value inside clears that image.
		pendingBranding: jsonb().$type<AirsidePendingBranding>(),
		// The carrier's own provider credential, used only to run verification
		// checks against this provider — never to serve traffic. Verification
		// requests are not logged or billed by us, so they have to burn a
		// carrier credential rather than a platform one.
		verificationKeyCiphertext: text(),
		verificationKeyMasked: text(),
		verificationKeyUpdatedAt: timestamp(),
		// Custom carriers only: the managed credential we serve the carrier's
		// traffic with, and a replacement awaiting admin approval. Kept apart
		// from the verification key so test traffic bills a different account.
		providerKeyId: text().references(() => providerKey.id, {
			onDelete: "set null",
		}),
		pendingProviderKeyId: text().references(() => providerKey.id, {
			onDelete: "set null",
		}),
		// How the carrier's upstream usage is settled, set by admins only. See
		// AIRSIDE_BILLING_MODES in @llmgateway/shared/airside-billing.
		billingMode: text({ enum: ["payg", "postpaid", "payout"] })
			.notNull()
			.default("payg"),
		// Admin-only trust flag. Price updates and fare changes the carrier
		// files are approved on arrival, and the worker applies the prices the
		// carrier publishes on its /v1/models the same way.
		autoApproveFares: boolean().notNull().default(false),
		// Extends `autoApproveFares` to changes filed with an Airside API key;
		// has no effect without it.
		autoApproveApiFares: boolean().notNull().default(false),
		// Self-declared public profile, shown on the provider page and read by
		// compliance routing. SOC 2 and ISO 27001 need a `providerAuditReport`.
		website: text(),
		privacyPolicyUrl: text(),
		termsUrl: text(),
		statusPageUrl: text(),
		legalEntity: text(),
		// ISO 3166-1 alpha-2.
		headquarters: text(),
		apiTraining: boolean(),
		promptLogging: boolean(),
		retentionPeriod: text(),
		gdpr: boolean(),
		// 0 = none, 1 = Type I, 2 = Type II, null = not stated.
		soc2: integer(),
		iso27001: boolean(),
		hipaa: boolean(),
		profileUpdatedAt: timestamp(),
		claimedBy: text().references(() => user.id, { onDelete: "set null" }),
		requestedByPlatform: boolean(),
		status: text({ enum: ["pending", "active", "rejected", "revoked"] })
			.notNull()
			.default("pending"),
		reviewedBy: text(),
		reviewNote: text(),
		reviewedAt: timestamp(),
		revokedAt: timestamp(),
	},
	(table) => [
		// Only one live claim (pending or approved) per catalogue provider;
		// rejecting or revoking frees it up.
		uniqueIndex("provider_claim_active_provider_uidx")
			.on(table.providerId)
			.where(sql`status IN ('pending', 'active')`),
		index("provider_claim_company_idx").on(table.providerCompanyId),
		index("provider_claim_status_idx").on(table.status),
	],
);

// The auditor's document behind a certification a carrier states on its
// profile, one per kind. Confidential: only the carrier's crew and admins may
// open it. Saving a profile that no longer states the certification deletes it.
export const providerAuditReport = snakeCase.table(
	"provider_audit_report",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		providerClaimId: text()
			.notNull()
			.references(() => providerClaim.id, { onDelete: "cascade" }),
		// See AUDIT_REPORT_KINDS in @llmgateway/shared/airside-audit-reports.
		kind: text({ enum: ["soc2_type1", "soc2_type2", "iso27001"] }).notNull(),
		fileName: text().notNull(),
		size: integer().notNull(),
		// The PDF. Leave it out of every query that lists reports.
		content: bytea().notNull(),
		uploadedBy: text().references(() => user.id, { onDelete: "set null" }),
	},
	(table) => [
		unique("provider_audit_report_claim_kind_unique").on(
			table.providerClaimId,
			table.kind,
		),
	],
);

// The claims an Airworthy certificate attests, frozen at issue time. A live
// claim whose public profile drifts from this snapshot stops showing the stamp
// until it is re-certified.
export interface AirworthyAttestedProfile {
	legalEntity: string | null;
	headquarters: string | null;
	apiTraining: boolean | null;
	promptLogging: boolean | null;
	retentionPeriod: string | null;
	gdpr: boolean | null;
	soc2: 0 | 1 | 2 | null;
	iso27001: boolean | null;
	// Absent on certificates issued before carriers could declare HIPAA.
	hipaa?: boolean | null;
}

// Airworthy: LLM Gateway's certificate that an Airside carrier's declared
// data handling, jurisdiction and audits were reviewed against evidence.
// Issued and revoked by admins only; one active certificate per provider.
export const providerCertification = snakeCase.table(
	"provider_certification",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerClaimId: text()
			.notNull()
			.references(() => providerClaim.id, { onDelete: "cascade" }),
		providerId: text().notNull(),
		// Public, printed on the stamp and the certificate.
		certificateNumber: text().notNull(),
		status: text({ enum: ["active", "revoked"] })
			.notNull()
			.default("active"),
		attested: jsonb().$type<AirworthyAttestedProfile>().notNull(),
		// Internal review notes: the evidence that was checked.
		reviewNote: text(),
		issuedAt: timestamp().notNull().defaultNow(),
		expiresAt: timestamp().notNull(),
		issuedBy: text().references(() => user.id, { onDelete: "set null" }),
		revokedAt: timestamp(),
		revokedBy: text().references(() => user.id, { onDelete: "set null" }),
		revokeReason: text(),
	},
	(table) => [
		uniqueIndex("provider_certification_number_uidx").on(
			table.certificateNumber,
		),
		uniqueIndex("provider_certification_active_provider_uidx")
			.on(table.providerId)
			.where(sql`status = 'active'`),
		index("provider_certification_claim_idx").on(table.providerClaimId),
	],
);

// A model listed by a provider company for one of its claimed providers.
// Non-pricing fields are provider-editable in place; pricing lives in
// `provider_price_filing` rows and only ever changes through an approved
// filing. A newly added model stays `draft` until its initial filing is
// approved. Prices are text to preserve exponent notation (see customModel).
export interface AirsideModelMetadataChanges {
	quantization?: Quantization | null;
	displayName?: string | null;
	description?: string | null;
	family?: string;
	contextSize?: number | null;
	maxOutput?: number | null;
	streaming?: boolean;
	vision?: boolean;
	audio?: boolean;
	tools?: boolean;
	supportedToolChoices?: ToolChoiceMode[] | null;
	requiresBase64Images?: boolean;
	jsonOutput?: boolean;
	jsonOutputSchema?: boolean;
	reasoning?: boolean;
	reasoningMaxTokens?: boolean;
	reasoningEfforts?: string[] | null;
	webSearch?: boolean;
	webSearchFormat?: WebSearchFormat | null;
	maxRpm?: number | null;
	maxRpd?: number | null;
	rateLimitScope?: "global" | "per_org";
	rateLimitMode?: "strict" | "soft";
}

export interface AirsidePendingBranding {
	name?: string;
	logoUrl?: string | null;
	iconUrl?: string | null;
}

export const providerDraftModel = snakeCase.table(
	"provider_draft_model",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		providerId: text().notNull(),
		// The public catalogue id (e.g. "glm-5.2-air").
		modelName: text().notNull(),
		// The id the provider's API expects; set once at registration or
		// copied from the catalogue on import, never edited afterwards.
		externalId: text().notNull(),
		apiFormat: text({
			enum: [
				"provider-native",
				"openai-chat-completions",
				"openai-responses",
				"google-vertex",
			],
		})
			.$type<ProviderApiFormat>()
			.notNull()
			.default("provider-native"),
		// Serves typed decisions on the carrier's OpenAI-compatible
		// `/v1/decisions` instead of chat; set once at registration.
		decisions: boolean().notNull().default(false),
		displayName: text(),
		description: text(),
		family: text(),
		quantization: text().$type<Quantization>(),
		contextSize: integer(),
		maxOutput: integer(),
		streaming: boolean().notNull().default(true),
		vision: boolean().notNull().default(false),
		audio: boolean().notNull().default(false),
		tools: boolean().notNull().default(false),
		// Which `tool_choice` modes the deployment accepts (subset of
		// ToolChoiceMode); null = all of them. Carriers narrow this when their
		// serving stack mishandles a mode, e.g. answering "required" with the
		// raw tool markup as assistant content.
		supportedToolChoices: jsonb().$type<ToolChoiceMode[]>(),
		// The endpoint takes images only as data URLs, so the gateway fetches
		// remote image URLs and inlines them before the request goes upstream.
		requiresBase64Images: boolean().notNull().default(false),
		jsonOutput: boolean().notNull().default(false),
		jsonOutputSchema: boolean().notNull().default(false),
		reasoning: boolean().notNull().default(false),
		reasoningMaxTokens: boolean().notNull().default(false),
		// Which unified reasoning_effort tiers the deployment accepts
		// (subset of ReasoningEffort); null = parameter unsupported.
		reasoningEfforts: jsonb().$type<string[]>(),
		webSearch: boolean().notNull().default(false),
		// Which OpenAI-compatible shape the endpoint takes web search in; null
		// leaves the provider's built-in translation, if any.
		webSearchFormat: text({ enum: ["web_search_options", "web_search_tool"] }),
		// Carrier-managed request caps. Admin `rate_limit` rows for the same
		// provider/model always take precedence over these.
		maxRpm: integer(),
		maxRpd: integer(),
		// How the carrier's own caps are bucketed. "global" is a single counter
		// across every organization — what a carrier means by "my deployment
		// takes 60 rpm" — and is the default. "per_org" gives each organization
		// its own counter, so total upstream load scales with tenant count.
		rateLimitScope: text({ enum: ["global", "per_org"] })
			.notNull()
			.default("global"),
		// Same semantics as `rate_limit.mode`.
		rateLimitMode: text({ enum: ["strict", "soft"] })
			.notNull()
			.default("strict"),
		status: text({ enum: ["draft", "active", "rejected", "delisted"] })
			.notNull()
			.default("draft"),
		createdBy: text().references(() => user.id, { onDelete: "set null" }),
		delistedAt: timestamp(),
		// Why the listing left service: the carrier removed it, or an admin
		// revoked the claim it was listed under.
		delistReason: text({ enum: ["removed", "claim_revoked", "admin"] }),
		// A delisted model's carrier asked to put it back in service. Set until
		// an admin approves (relisting it) or rejects the request.
		relistRequestedAt: timestamp(),
		relistRequestedBy: text().references(() => user.id, {
			onDelete: "set null",
		}),
		// The admin's answer to the last rejected relist request.
		relistReviewedAt: timestamp(),
		relistReviewNote: text(),
		// Mapping fields a catalogue import carries over from the static entry
		// that the listing form does not manage. Materialized with the listing
		// so it keeps serving the same way once the static entry is removed.
		catalogueMetadata: jsonb().$type<AirsideCatalogueMetadata>(),
		// The carrier's own cap on images per chat request, written only once a
		// test request with that many images passed. A cap in
		// `catalogueMetadata` (model catalogue or admin) takes precedence.
		carrierMaxChatInputImages: integer(),
		// The run testing, or that last tested, the carrier's image cap. No FK:
		// the run already references this row.
		imageLimitVerificationId: text(),
		// Fingerprint of the key and endpoint `carrierMaxChatInputImages` was
		// last tested on. The worker tests again when the current one differs.
		imageLimitFingerprint: text(),
		// Set while the carrier has taken an active listing out of service; its
		// catalogue mappings are inactive until resumed. No review involved.
		pausedAt: timestamp(),
	},
	(table) => [
		// Uniqueness applies only to live rows so a delisted model name can be
		// re-listed later.
		uniqueIndex("provider_draft_model_provider_name_uidx")
			.on(table.providerId, table.modelName)
			.where(sql`status <> 'delisted'`),
		index("provider_draft_model_company_idx").on(table.providerCompanyId),
		index("provider_draft_model_status_idx").on(table.status),
		// The listing's model name becomes a public model id: keep it in sync
		// with MODEL_ID_PATTERN in packages/models/src/model-id.ts.
		check(
			"provider_draft_model_model_name_check",
			sql`${table.modelName} ~ '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$'`,
		),
	],
);

export type ProviderModelVerificationStatus =
	"queued" | "running" | "passed" | "failed";

export type ProviderModelVerificationCheckStatus =
	"queued" | "running" | "passed" | "failed" | "skipped";

// One upstream request a check made. Checks that walk a ladder — tool_choice
// modes, reasoning effort tiers — send several, and only the breakdown says
// which variant the deployment actually served.
export interface ProviderModelVerificationProbe {
	/** What varied for this request, e.g. `reasoning_effort: medium`. */
	label: string;
	status: "passed" | "failed";
	feedback?: string;
	/** A failure that proves nothing (timeout, 5xx), so it narrows nothing. */
	inconclusive?: boolean;
}

export interface ProviderModelVerificationCheck {
	id: string;
	label: string;
	status: ProviderModelVerificationCheckStatus;
	feedback?: string;
	/** Set when a check passed only after retrying a timed-out request. */
	warning?: string;
	/**
	 * Optional checks this check missed. They warn while optional and fail
	 * the check once they become required.
	 */
	optionalWarnings?: string[];
	/** Per-request breakdown; present only for checks that probe variants. */
	probes?: ProviderModelVerificationProbe[];
}

export interface ProviderModelVerificationTarget {
	providerId: string;
	/** Carrier credential used to prove this snapshot; absent on legacy runs. */
	providerKeyId?: string;
	credentialFingerprint?: string;
	/** Set only by the worker after gateway-accounted execution. */
	gatewayExecutionVersion?: 1;
	modelName: string;
	externalId: string;
	apiFormat?: RequestApiFormat;
	/** A decision listing, probed on `/v1/decisions` instead of chat. */
	decisions?: boolean;
	/** Regional deployment of the mapping; undefined targets the default region. */
	region?: string | null;
	streaming: boolean;
	vision: boolean;
	audio: boolean;
	tools: boolean;
	/** Declared `tool_choice` modes; null/empty means all of them. */
	supportedToolChoices?: ToolChoiceMode[] | null;
	/** Images go upstream inlined only, so preflight skips the image URL probe. */
	requiresBase64Images?: boolean;
	jsonOutput: boolean;
	jsonOutputSchema: boolean;
	reasoning: boolean;
	reasoningMaxTokens: boolean;
	reasoningEfforts: string[] | null;
	webSearch: boolean;
	/** Web search wire format; unset on runs queued before it existed. */
	webSearchFormat?: WebSearchFormat | null;
	/** Declared limits; unset on runs queued before they were verified. */
	contextSize?: number | null;
	maxOutput?: number | null;
	/** The listing declares a cached input price, so repeats must report cache hits. */
	promptCaching?: boolean;
	/** Images one chat request may carry; tested with exactly that many. */
	maxChatInputImages?: number | null;
	/**
	 * Set on a run that sends only these checks. It proves nothing else about
	 * the listing, so it never counts as a preflight.
	 */
	onlyChecks?: string[];
	/** Proposed prices before a new listing has a filing. */
	pricing?: {
		inputPrice: string;
		outputPrice: string;
		cachedInputPrice?: string | null;
		requestPrice?: string | null;
	};
}

// One queued verification of an Airside mapping or a catalogue mapping. The
// target is frozen when queued so an edit cannot change what a completed run
// proved. A supplied or carrier-stored credential is copied into this row,
// encrypted for it alone, and erased on terminal status.
export const providerModelVerification = snakeCase.table(
	"provider_model_verification",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		// Null for admin-initiated runs against a catalogue mapping, which
		// belong to no carrier.
		providerCompanyId: text().references(() => providerCompany.id, {
			onDelete: "cascade",
		}),
		// "carrier" runs are queued from Airside and always carry a company;
		// "admin" runs are queued from the admin dashboard and resolve their
		// credential without an active provider claim.
		initiatedBy: text({ enum: ["carrier", "admin"] })
			.notNull()
			.default("carrier"),
		// Null for an unsubmitted new mapping; populated for an existing mapping
		// and when a successful new-mapping verification is consumed.
		draftModelId: text().references(() => providerDraftModel.id, {
			onDelete: "cascade",
		}),
		// Set when the run targets a live catalogue mapping instead of a draft.
		modelProviderMappingId: text().references(() => modelProviderMapping.id, {
			onDelete: "cascade",
		}),
		requestedBy: text().references(() => user.id, { onDelete: "set null" }),
		target: jsonb().$type<ProviderModelVerificationTarget>().notNull(),
		checks: jsonb().$type<ProviderModelVerificationCheck[]>().notNull(),
		status: text({ enum: ["queued", "running", "passed", "failed"] })
			.notNull()
			.default("queued"),
		credentialCiphertext: text(),
		credentialSource: text({
			enum: ["supplied", "carrier", "managed", "environment"],
		})
			.notNull()
			.default("supplied"),
		summary: text(),
		// Listing capabilities this run's failed checks cleared, so the carrier
		// is told what the failure dropped instead of finding a toggle off.
		demotedCapabilities: jsonb().$type<string[]>(),
		attempts: integer().notNull().default(0),
		startedAt: timestamp(),
		completedAt: timestamp(),
		// Set when a passed new-mapping verification creates the draft model.
		submittedAt: timestamp(),
	},
	(table) => [
		index("provider_model_verification_company_idx").on(
			table.providerCompanyId,
			table.createdAt,
		),
		index("provider_model_verification_model_idx").on(
			table.draftModelId,
			table.createdAt,
		),
		index("provider_model_verification_mapping_idx").on(
			table.modelProviderMappingId,
			table.createdAt,
		),
		index("provider_model_verification_queue_idx").on(
			table.status,
			table.createdAt,
		),
		uniqueIndex("provider_model_verification_active_model_uidx")
			.on(table.draftModelId)
			.where(
				sql`draft_model_id IS NOT NULL AND status IN ('queued', 'running')`,
			),
		uniqueIndex("provider_model_verification_active_mapping_uidx")
			.on(table.modelProviderMappingId)
			.where(
				sql`model_provider_mapping_id IS NOT NULL AND status IN ('queued', 'running')`,
			),
	],
);

export const INFERENCE_PROOF_STATUSES = [
	"pending",
	"passed",
	"not_passed",
	"rejected",
	"alarm",
	"inconclusive",
	"unavailable",
	"expired",
] as const;

export const providerInferenceProof = snakeCase.table(
	"provider_inference_proof",
	{
		id: text().primaryKey(),
		draftModelId: text()
			.notNull()
			.references(() => providerDraftModel.id, { onDelete: "cascade" }),
		createdAt: timestamp().notNull().defaultNow(),
		completedAt: timestamp(),
		checkpoint: text().notNull(),
		commitment: text().notNull(),
		probeCount: integer().notNull(),
		status: text({ enum: INFERENCE_PROOF_STATUSES })
			.notNull()
			.default("pending"),
		proofLatencyMs: integer(),
		verdict: text(),
	},
	(table) => [
		index("provider_inference_proof_draft_idx").on(
			table.draftModelId,
			table.createdAt,
		),
	],
);

export interface AirsideCatalogueMetadata {
	supportsDeveloperRole?: boolean;
	supportsAssistantPrefill?: boolean;
	maxChatInputImages?: number;
	maxTemperature?: number;
	minCacheableTokens?: number;
	supportedParameters?: string[];
	reasoningOutput?: "omit";
	stability?: "stable" | "beta" | "unstable" | "experimental";
	webSearchPrice?: string;
	webSearchForcedOnly?: boolean;
	cacheWriteInputPrice?: string;
	cacheWriteInputPrice1h?: string;
	cacheReadInputPrice?: string;
}

// Per-region price override carried by a price filing. Missing optional
// fields inherit the filing's flat (default-region) values.
export interface AirsideRegionPrice {
	region: string;
	inputPrice: string;
	outputPrice: string;
	cachedInputPrice?: string | null;
	requestPrice?: string | null;
}

// A pricing proposal ("tariff filing") for a provider-listed model. Admins
// approve or reject filings in the admin dashboard; the model's effective
// pricing is its most recently approved filing. `kind: "initial"` filings
// activate the model itself on approval.
export const providerPriceFiling = snakeCase.table(
	"provider_price_filing",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		draftModelId: text()
			.notNull()
			.references(() => providerDraftModel.id, { onDelete: "cascade" }),
		// Denormalized for company-scoped listings without a join through the model.
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		// "metadata" filings carry the proposed non-price changes in `metadata`
		// and copy the current prices so the row stays self-describing.
		kind: text({ enum: ["initial", "update", "metadata"] })
			.notNull()
			.default("update"),
		inputPrice: text().notNull(),
		outputPrice: text().notNull(),
		cachedInputPrice: text(),
		requestPrice: text(),
		// Per-region price overrides; an approved filing's set fully replaces the
		// listing's regional pricing. Null/empty = default-region pricing only.
		regionPrices: jsonb().$type<AirsideRegionPrice[]>(),
		metadata: jsonb().$type<AirsideModelMetadataChanges>(),
		historyOldValue: jsonb().$type<Record<string, unknown>>(),
		status: text({ enum: ["pending", "approved", "rejected"] })
			.notNull()
			.default("pending"),
		requestedBy: text().references(() => user.id, { onDelete: "set null" }),
		requestedByPlatform: boolean(),
		// The `providerCompanyApiKey` it was filed with; null for the console.
		requestedViaApiKeyId: text(),
		note: text(),
		// Approved without review under the claim's `autoApproveFares`.
		autoApproved: boolean().notNull().default(false),
		fromModelsEndpoint: boolean(),
		reviewedBy: text(),
		reviewNote: text(),
		reviewedAt: timestamp(),
		carrierWithdrawal: jsonb().$type<{
			userId: string | null;
			platform: boolean;
			apiKeyId?: string | null;
		}>(),
	},
	(table) => [
		// One filing can be in flight per model at a time.
		uniqueIndex("provider_price_filing_pending_model_uidx")
			.on(table.draftModelId)
			.where(sql`status = 'pending'`),
		index("provider_price_filing_company_idx").on(table.providerCompanyId),
		index("provider_price_filing_status_idx").on(table.status),
	],
);

// Provider-wide routing knobs, optionally overridden for one model: a traffic
// discount and the gateway margin the carrier accepts. Deliberately separate from
// `routing_score_multiplier` (the admin-only prioritization knob): the gateway
// reads this table directly and adds both signals at the scoring seam.
// Both values are fractions (0.1 = 10%), like `discount.discountPercent`.
export const providerRoutingSettings = snakeCase.table(
	"provider_routing_settings",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		providerId: text().notNull(),
		modelId: text(),
		discountPercent: decimal().notNull().default("0"),
		marginPercent: decimal().notNull().default("0.2"),
	},
	(table) => [
		uniqueIndex("provider_routing_settings_provider_default_uidx")
			.on(table.providerId)
			.where(sql`model_id IS NULL`),
		uniqueIndex("provider_routing_settings_provider_model_uidx")
			.on(table.providerId, table.modelId)
			.where(sql`model_id IS NOT NULL`),
		index("provider_routing_settings_company_idx").on(table.providerCompanyId),
	],
);

// A carrier's requested change to its routing knobs ("fare change"). Like
// price filings, routing changes only take effect once an admin approves the
// filing — approval writes the values into `provider_routing_settings`.
export const providerRoutingFiling = snakeCase.table(
	"provider_routing_filing",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		providerId: text().notNull(),
		modelId: text(),
		discountPercent: decimal().notNull(),
		marginPercent: decimal().notNull(),
		previousMarginPercent: decimal(),
		previousDiscountPercent: decimal(),
		status: text({ enum: ["pending", "approved", "rejected"] })
			.notNull()
			.default("pending"),
		// "admin" filings record a fare an admin set directly; they are created
		// already approved, so the history shows every change to the knobs.
		initiatedBy: text({ enum: ["carrier", "admin"] })
			.notNull()
			.default("carrier"),
		// Admin-only: the model override was removed and the model falls back to
		// the default fare (recorded in the discount/margin columns).
		clearsOverride: boolean().notNull().default(false),
		// Approved without review under the claim's `autoApproveFares`.
		autoApproved: boolean().notNull().default(false),
		requestedBy: text().references(() => user.id, { onDelete: "set null" }),
		requestedByPlatform: boolean(),
		requestedViaApiKeyId: text(),
		reviewedBy: text(),
		reviewNote: text(),
		reviewedAt: timestamp(),
		carrierWithdrawal: jsonb().$type<{
			userId: string | null;
			platform: boolean;
			apiKeyId?: string | null;
		}>(),
	},
	(table) => [
		uniqueIndex("provider_routing_filing_pending_default_uidx")
			.on(table.providerId)
			.where(sql`model_id IS NULL AND status = 'pending'`),
		uniqueIndex("provider_routing_filing_pending_model_uidx")
			.on(table.providerId, table.modelId)
			.where(sql`model_id IS NOT NULL AND status = 'pending'`),
		index("provider_routing_filing_company_idx").on(table.providerCompanyId),
		index("provider_routing_filing_status_idx").on(table.status),
	],
);

export const providerApprovalHistory = snakeCase.table(
	"provider_approval_history",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		providerId: text(),
		modelName: text(),
		subjectId: text().notNull(),
		// The listing of an archived `providerPriceFiling`.
		listingId: text(),
		type: text({
			enum: [
				"claim",
				"claim_revocation",
				"audit_report",
				"listing",
				"price",
				"metadata",
				"branding",
				"delisting",
				"relisting",
				"provider_key",
				"carrier_settings",
				"company_settings",
				"ownership",
			],
		}).notNull(),
		status: text({
			enum: [
				"pending",
				"approved",
				"rejected",
				"withdrawn",
				"revoked",
				"closed",
				"uploaded",
			],
		}).notNull(),
		requestedAt: timestamp(),
		requestedBy: text(),
		requestedByPlatform: boolean().notNull().default(false),
		requestedViaApiKeyId: text(),
		decidedAt: timestamp(),
		withdrawnBy: text(),
		withdrawnByPlatform: boolean().notNull().default(false),
		withdrawnViaApiKeyId: text(),
		// Who of us decided it. For admins only, never shown to the company.
		decidedByUserId: text(),
		decisionMode: text({ enum: ["manual", "automatic", "withdrawn"] }),
		oldValue: jsonb().$type<Record<string, unknown>>(),
		newValue: jsonb().$type<Record<string, unknown>>(),
		note: text(),
		requestNote: text(),
	},
	(table) => [
		index("provider_approval_history_company_idx").on(table.providerCompanyId),
		uniqueIndex("provider_approval_history_pending_subject_uidx")
			.on(table.providerCompanyId, table.type, table.subjectId)
			.where(sql`status = 'pending'`),
	],
);

// Monthly settlement of a payout-mode Airside carrier. The worker refreshes
// `draft` rows from global_model_stats until an admin approves them; the wire
// is sent manually and then marked paid. See AIRSIDE_PAYOUT_STATUSES.
export const airsidePayoutStatement = snakeCase.table(
	"airside_payout_statement",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerCompanyId: text()
			.notNull()
			.references(() => providerCompany.id, { onDelete: "cascade" }),
		providerId: text().notNull(),
		// UTC calendar month, [periodStart, periodEnd).
		periodStart: timestamp().notNull(),
		periodEnd: timestamp().notNull(),
		requestCount: integer().notNull().default(0),
		// Platform-paid (credits-mode) traffic billed at the carrier's prices.
		grossAmount: decimal().notNull().default("0"),
		// Gateway margin on that traffic (provider_margin_amount).
		gatewayFeeAmount: decimal().notNull().default("0"),
		// Signed admin correction: payout = gross - fee + adjustment.
		adjustmentAmount: decimal().notNull().default("0"),
		adjustmentNote: text(),
		status: text({ enum: ["draft", "approved", "paid"] })
			.notNull()
			.default("draft"),
		computedAt: timestamp().notNull().defaultNow(),
		approvedAt: timestamp(),
		approvedBy: text().references(() => user.id, { onDelete: "set null" }),
		paidAt: timestamp(),
		paidBy: text().references(() => user.id, { onDelete: "set null" }),
		// Wire or transfer reference, for reconciliation.
		paymentReference: text(),
	},
	(table) => [
		// One statement per carrier and month, whichever company holds it.
		uniqueIndex("airside_payout_statement_provider_period_uidx").on(
			table.providerId,
			table.periodStart,
		),
		index("airside_payout_statement_company_idx").on(table.providerCompanyId),
		index("airside_payout_statement_status_idx").on(table.status),
	],
);

// Project hourly statistics aggregation - used for fast dashboard queries
/**
 * BYOK (`used_mode = 'api-keys'`) subset of the error and latency columns on
 * the tenant hourly rollups. `log.used_mode` is only ever credits or api-keys,
 * so the credits figure is the total minus this subset.
 */
function apiKeysModeColumns() {
	return {
		apiKeysClientErrorCount: integer().notNull().default(0),
		apiKeysGatewayErrorCount: integer().notNull().default(0),
		apiKeysUpstreamErrorCount: integer().notNull().default(0),
		apiKeysTotalDuration: bigint({ mode: "number" }).notNull().default(0),
		apiKeysDurationCount: integer().notNull().default(0),
		apiKeysTotalTimeToFirstToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		apiKeysTimeToFirstTokenCount: integer().notNull().default(0),
		apiKeysTotalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		apiKeysTimeToFirstReasoningTokenCount: integer().notNull().default(0),
	};
}

export const projectHourlyStats = snakeCase.table(
	"project_hourly_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text().notNull(),
		hourTimestamp: timestamp().notNull(), // Start of the hour bucket
		// Request counts
		requestCount: integer().notNull().default(0),
		errorCount: integer().notNull().default(0),
		cacheCount: integer().notNull().default(0),
		streamedCount: integer().notNull().default(0),
		nonStreamedCount: integer().notNull().default(0),
		// Unified finish reason counts
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		// Error type counts (subset of errorCount)
		clientErrorCount: integer().notNull().default(0),
		gatewayErrorCount: integer().notNull().default(0),
		upstreamErrorCount: integer().notNull().default(0),
		// Token counts
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		totalTokens: decimal().notNull().default("0"),
		reasoningTokens: decimal().notNull().default("0"),
		cachedTokens: decimal().notNull().default("0"),
		cacheWriteTokens: decimal().notNull().default("0"),
		// Latency. Sums plus their own sample counts, never a stored average: the
		// live refresh accumulates slices with `col + excluded.col`. Summed over a
		// whole project-hour these exceed int32, so the sums are bigint.
		//
		// `durationCount` is not the same thing as `requestCount`: a bucket
		// aggregated before these columns existed carries a zero count, which is
		// what lets the read side say "unknown" rather than "0 ms".
		totalDuration: bigint({ mode: "number" }).notNull().default(0),
		durationCount: integer().notNull().default(0),
		// The TTFT column names match model_provider_mapping_history so
		// avgEffectiveTtft() works on these rows unchanged — without the reasoning
		// pair the tenant axis would report a different metric than the model axis
		// for every reasoning model. Only streamed, non-cached, successful requests
		// record either sample, hence the separate counts.
		totalTimeToFirstToken: bigint({ mode: "number" }).notNull().default(0),
		timeToFirstTokenCount: integer().notNull().default(0),
		totalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		// Costs
		cost: real().notNull().default(0),
		inputCost: real().notNull().default(0),
		outputCost: real().notNull().default(0),
		requestCost: real().notNull().default(0),
		webSearchCost: real().notNull().default(0),
		dataStorageCost: real().notNull().default(0),
		discountSavings: real().notNull().default(0),
		imageInputCost: real().notNull().default(0),
		imageOutputCost: real().notNull().default(0),
		audioInputCost: real().notNull().default(0),
		audioOutputCost: real().notNull().default(0),
		videoOutputCost: real().notNull().default(0),
		cachedInputCost: real().notNull().default(0),
		cacheWriteInputCost: real().notNull().default(0),
		// Per-mode breakdowns
		creditsRequestCount: integer().notNull().default(0),
		apiKeysRequestCount: integer().notNull().default(0),
		creditsCost: real().notNull().default(0),
		apiKeysCost: real().notNull().default(0),
		creditsDataStorageCost: real().notNull().default(0),
		apiKeysDataStorageCost: real().notNull().default(0),
		...apiKeysModeColumns(),
	},
	(table) => [
		// Unique constraint for one record per project-hour (also creates implicit index)
		unique().on(table.projectId, table.hourTimestamp),
		// Index for worker refresh queries (find hours to update)
		index("project_hourly_stats_hour_timestamp_idx").on(table.hourTimestamp),
		// Covers dashboard spend without reading wide hourly rows.
		index("project_hourly_stats_dashboard_spend_idx").on(
			table.hourTimestamp,
			table.projectId,
			table.cost,
			table.creditsCost,
			table.apiKeysCost,
			table.apiKeysDataStorageCost,
		),
	],
);

// Project hourly model statistics aggregation - model breakdown per hour
export const projectHourlyModelStats = snakeCase.table(
	"project_hourly_model_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text().notNull(),
		hourTimestamp: timestamp().notNull(), // Start of the hour bucket
		usedModel: text().notNull(),
		usedProvider: text().notNull(),
		// Request counts
		requestCount: integer().notNull().default(0),
		errorCount: integer().notNull().default(0),
		cacheCount: integer().notNull().default(0),
		streamedCount: integer().notNull().default(0),
		nonStreamedCount: integer().notNull().default(0),
		// Unified finish reason counts
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		// Error type counts (subset of errorCount)
		clientErrorCount: integer().notNull().default(0),
		gatewayErrorCount: integer().notNull().default(0),
		upstreamErrorCount: integer().notNull().default(0),
		// Token counts
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		totalTokens: decimal().notNull().default("0"),
		reasoningTokens: decimal().notNull().default("0"),
		cachedTokens: decimal().notNull().default("0"),
		cacheWriteTokens: decimal().notNull().default("0"),
		// See project_hourly_stats: latency sums and their sample counts.
		totalDuration: bigint({ mode: "number" }).notNull().default(0),
		durationCount: integer().notNull().default(0),
		totalTimeToFirstToken: bigint({ mode: "number" }).notNull().default(0),
		timeToFirstTokenCount: integer().notNull().default(0),
		totalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		// Costs
		cost: real().notNull().default(0),
		inputCost: real().notNull().default(0),
		outputCost: real().notNull().default(0),
		requestCost: real().notNull().default(0),
		webSearchCost: real().notNull().default(0),
		dataStorageCost: real().notNull().default(0),
		discountSavings: real().notNull().default(0),
		imageInputCost: real().notNull().default(0),
		imageOutputCost: real().notNull().default(0),
		audioInputCost: real().notNull().default(0),
		audioOutputCost: real().notNull().default(0),
		videoOutputCost: real().notNull().default(0),
		cachedInputCost: real().notNull().default(0),
		cacheWriteInputCost: real().notNull().default(0),
		// Gateway margin earned on Airside-carrier traffic:
		// SUM(log.cost * log.providerMarginPercent) for credits-mode, non-cached
		// requests. 0 for providers without routing settings.
		providerMarginAmount: real().notNull().default(0),
		// Per-mode breakdowns
		creditsRequestCount: integer().notNull().default(0),
		apiKeysRequestCount: integer().notNull().default(0),
		creditsCost: real().notNull().default(0),
		apiKeysCost: real().notNull().default(0),
		creditsDataStorageCost: real().notNull().default(0),
		apiKeysDataStorageCost: real().notNull().default(0),
		...apiKeysModeColumns(),
	},
	(table) => [
		// Unique constraint for one record per project-hour-model-provider
		unique().on(
			table.projectId,
			table.hourTimestamp,
			table.usedModel,
			table.usedProvider,
		),
		// Index for dashboard queries (project + time range)
		index("project_hourly_model_stats_project_id_hour_timestamp_idx").on(
			table.projectId,
			table.hourTimestamp,
		),
		// Index for worker refresh queries
		index("project_hourly_model_stats_hour_timestamp_idx").on(
			table.hourTimestamp,
		),
		// Index for admin model detail queries (global aggregation by model)
		index("project_hourly_model_stats_used_model_hour_timestamp_idx").on(
			table.usedModel,
			table.hourTimestamp,
		),
		// Index for admin provider+model queries
		index("project_hourly_model_stats_p_m_time_idx").on(
			table.usedProvider,
			table.usedModel,
			table.hourTimestamp,
		),
	],
);

// Project hourly source statistics — per-project aggregation by the x-source
// header (e.g. coding agents). Mirrors projectHourlyModelStats but keyed by
// source. NULL log.source rows are stored under the literal 'unknown' so the
// unique constraint and onConflictDoUpdate target stay valid.
export const projectHourlySourceStats = snakeCase.table(
	"project_hourly_source_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text().notNull(),
		hourTimestamp: timestamp().notNull(), // Start of the hour bucket
		source: text().notNull(),
		// Request counts
		requestCount: integer().notNull().default(0),
		errorCount: integer().notNull().default(0),
		cacheCount: integer().notNull().default(0),
		streamedCount: integer().notNull().default(0),
		nonStreamedCount: integer().notNull().default(0),
		// Unified finish reason counts
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		// Error type counts (subset of errorCount)
		clientErrorCount: integer().notNull().default(0),
		gatewayErrorCount: integer().notNull().default(0),
		upstreamErrorCount: integer().notNull().default(0),
		// Token counts
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		totalTokens: decimal().notNull().default("0"),
		reasoningTokens: decimal().notNull().default("0"),
		cachedTokens: decimal().notNull().default("0"),
		cacheWriteTokens: decimal().notNull().default("0"),
		// See project_hourly_stats: latency sums and their sample counts.
		totalDuration: bigint({ mode: "number" }).notNull().default(0),
		durationCount: integer().notNull().default(0),
		totalTimeToFirstToken: bigint({ mode: "number" }).notNull().default(0),
		timeToFirstTokenCount: integer().notNull().default(0),
		totalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		// Costs
		cost: real().notNull().default(0),
		inputCost: real().notNull().default(0),
		outputCost: real().notNull().default(0),
		requestCost: real().notNull().default(0),
		webSearchCost: real().notNull().default(0),
		dataStorageCost: real().notNull().default(0),
		discountSavings: real().notNull().default(0),
		imageInputCost: real().notNull().default(0),
		imageOutputCost: real().notNull().default(0),
		audioInputCost: real().notNull().default(0),
		audioOutputCost: real().notNull().default(0),
		videoOutputCost: real().notNull().default(0),
		cachedInputCost: real().notNull().default(0),
		cacheWriteInputCost: real().notNull().default(0),
		// Per-mode breakdowns
		creditsRequestCount: integer().notNull().default(0),
		apiKeysRequestCount: integer().notNull().default(0),
		creditsCost: real().notNull().default(0),
		apiKeysCost: real().notNull().default(0),
		creditsDataStorageCost: real().notNull().default(0),
		apiKeysDataStorageCost: real().notNull().default(0),
	},
	(table) => [
		// Unique constraint for one record per project-hour-source
		unique().on(table.projectId, table.hourTimestamp, table.source),
		// Index for dashboard queries (project + time range)
		index("project_hourly_source_stats_project_id_hour_timestamp_idx").on(
			table.projectId,
			table.hourTimestamp,
		),
		// Index for worker refresh queries
		index("project_hourly_source_stats_hour_timestamp_idx").on(
			table.hourTimestamp,
		),
		// Index for admin source detail queries (aggregation by source)
		index("project_hourly_source_stats_source_hour_timestamp_idx").on(
			table.source,
			table.hourTimestamp,
		),
	],
);

// Per-project source × model rollup: powers the per-agent model breakdown on
// the agents dashboard. Carries only volume, token and cost measures; the
// full metric set lives on projectHourlySourceStats / projectHourlyModelStats.
// NULL log.source is stored as 'unknown', like projectHourlySourceStats.
export const projectHourlySourceModelStats = snakeCase.table(
	"project_hourly_source_model_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text().notNull(),
		hourTimestamp: timestamp().notNull(), // Start of the hour bucket
		source: text().notNull(),
		usedModel: text().notNull(),
		usedProvider: text().notNull(),
		requestCount: integer().notNull().default(0),
		errorCount: integer().notNull().default(0),
		cacheCount: integer().notNull().default(0),
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		totalTokens: decimal().notNull().default("0"),
		reasoningTokens: decimal().notNull().default("0"),
		cachedTokens: decimal().notNull().default("0"),
		cacheWriteTokens: decimal().notNull().default("0"),
		cost: real().notNull().default(0),
		creditsRequestCount: integer().notNull().default(0),
		apiKeysRequestCount: integer().notNull().default(0),
		creditsCost: real().notNull().default(0),
		apiKeysCost: real().notNull().default(0),
	},
	(table) => [
		// Also serves dashboard reads (project + time range).
		unique("project_hourly_source_model_stats_bucket_unique").on(
			table.projectId,
			table.hourTimestamp,
			table.source,
			table.usedModel,
			table.usedProvider,
		),
	],
);

// Routed-request spend vs. the priciest-candidate baseline, per project, hour
// and route (`log.requestedModel`: auto, smart or dynamic/<name>).
export const projectHourlyRoutingStats = snakeCase.table(
	"project_hourly_routing_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text().notNull(),
		hourTimestamp: timestamp().notNull(),
		routeKey: text().notNull(),
		requestCount: integer().notNull().default(0),
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		cachedTokens: decimal().notNull().default("0"),
		cost: real().notNull().default(0),
		baselineCost: real().notNull().default(0),
	},
	(table) => [
		unique().on(table.projectId, table.hourTimestamp, table.routeKey),
		index("project_hourly_routing_stats_project_id_hour_timestamp_idx").on(
			table.projectId,
			table.hourTimestamp,
		),
	],
);

// Web search usage per project, hour, type and engine. `webSearchType` splits
// gateway-run from native search; `webSearchEngine` is the gateway engine, or
// for native search the provider that ran it.
export const projectHourlyWebSearchStats = snakeCase.table(
	"project_hourly_web_search_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		projectId: text().notNull(),
		hourTimestamp: timestamp().notNull(),
		webSearchType: text({ enum: ["native", "gateway"] }).notNull(),
		webSearchEngine: text().notNull(),
		usedProvider: text().notNull(),
		usedMode: text({ enum: ["api-keys", "credits"] }).notNull(),
		requestCount: integer().notNull().default(0),
		searchCount: integer().notNull().default(0),
		webSearchCost: real().notNull().default(0),
		// Total cost of those requests, web search included.
		cost: real().notNull().default(0),
	},
	(table) => [
		unique("project_hourly_web_search_stats_unique").on(
			table.projectId,
			table.hourTimestamp,
			table.webSearchType,
			table.webSearchEngine,
			table.usedProvider,
			table.usedMode,
		),
		index("project_hourly_web_search_stats_project_id_hour_timestamp_idx").on(
			table.projectId,
			table.hourTimestamp,
		),
		index("project_hourly_web_search_stats_hour_timestamp_engine_idx").on(
			table.hourTimestamp,
			table.webSearchType,
			table.webSearchEngine,
		),
	],
);

// API key hourly statistics aggregation - for per-key breakdown queries
export const apiKeyHourlyStats = snakeCase.table(
	"api_key_hourly_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		apiKeyId: text().notNull(),
		projectId: text().notNull(), // Denormalized for efficient queries
		hourTimestamp: timestamp().notNull(), // Start of the hour bucket
		// Request counts
		requestCount: integer().notNull().default(0),
		errorCount: integer().notNull().default(0),
		cacheCount: integer().notNull().default(0),
		streamedCount: integer().notNull().default(0),
		nonStreamedCount: integer().notNull().default(0),
		// Unified finish reason counts
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		// Error type counts (subset of errorCount)
		clientErrorCount: integer().notNull().default(0),
		gatewayErrorCount: integer().notNull().default(0),
		upstreamErrorCount: integer().notNull().default(0),
		// Token counts
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		totalTokens: decimal().notNull().default("0"),
		reasoningTokens: decimal().notNull().default("0"),
		cachedTokens: decimal().notNull().default("0"),
		cacheWriteTokens: decimal().notNull().default("0"),
		// See project_hourly_stats: latency sums and their sample counts.
		totalDuration: bigint({ mode: "number" }).notNull().default(0),
		durationCount: integer().notNull().default(0),
		totalTimeToFirstToken: bigint({ mode: "number" }).notNull().default(0),
		timeToFirstTokenCount: integer().notNull().default(0),
		totalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		// Costs
		cost: real().notNull().default(0),
		inputCost: real().notNull().default(0),
		outputCost: real().notNull().default(0),
		requestCost: real().notNull().default(0),
		webSearchCost: real().notNull().default(0),
		dataStorageCost: real().notNull().default(0),
		discountSavings: real().notNull().default(0),
		imageInputCost: real().notNull().default(0),
		imageOutputCost: real().notNull().default(0),
		audioInputCost: real().notNull().default(0),
		audioOutputCost: real().notNull().default(0),
		videoOutputCost: real().notNull().default(0),
		cachedInputCost: real().notNull().default(0),
		cacheWriteInputCost: real().notNull().default(0),
		// Per-mode breakdowns
		creditsRequestCount: integer().notNull().default(0),
		apiKeysRequestCount: integer().notNull().default(0),
		creditsCost: real().notNull().default(0),
		apiKeysCost: real().notNull().default(0),
		creditsDataStorageCost: real().notNull().default(0),
		apiKeysDataStorageCost: real().notNull().default(0),
		...apiKeysModeColumns(),
	},
	(table) => [
		// Unique constraint for one record per api-key-hour
		unique().on(table.apiKeyId, table.hourTimestamp),
		// Index for dashboard queries (api key + time range)
		index("api_key_hourly_stats_api_key_id_hour_timestamp_idx").on(
			table.apiKeyId,
			table.hourTimestamp,
		),
		// Index for project-level queries (all keys in a project)
		index("api_key_hourly_stats_project_id_hour_timestamp_idx").on(
			table.projectId,
			table.hourTimestamp,
		),
		// Index for worker refresh queries
		index("api_key_hourly_stats_hour_timestamp_idx").on(table.hourTimestamp),
	],
);

// Provider key hourly statistics aggregation — upstream spend per credential.
//
// `provider_key.usage` is a lifetime scalar the billing worker increments; it
// answers "has this key hit its cap" but nothing about when the spend happened
// or who caused it. This table is the time dimension: the same attributed
// upstream cost, bucketed hourly and split by project.
//
// The grain deliberately includes `projectId`. A provider key is not owned by
// one project the way an api_key is — a managed credential serves every
// organization at once — so a (providerKeyId, hour) grain could not be
// recomputed from a single project-hour bucket without `+=` upserts, which the
// aggregator's stale-bucket re-processing would double-count. Keeping the
// project in the key preserves the replace-on-recalculate semantics every
// sibling table relies on, and doubles as the per-tenant breakdown for a shared
// managed credential.
//
// Only rows with a non-null `log.providerKeyId` land here: env-var credentials
// and error paths that never resolved a credential are not attributable.
export const providerKeyHourlyStats = snakeCase.table(
	"provider_key_hourly_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerKeyId: text().notNull(),
		projectId: text().notNull(), // Denormalized for per-tenant breakdowns
		hourTimestamp: timestamp().notNull(), // Start of the hour bucket
		requestCount: integer().notNull().default(0),
		errorCount: integer().notNull().default(0),
		// Unified finish-reason split, so the error rate can exclude client
		// errors the same way deriveStabilityMetrics does elsewhere.
		clientErrorCount: integer().notNull().default(0),
		gatewayErrorCount: integer().notNull().default(0),
		upstreamErrorCount: integer().notNull().default(0),
		cacheCount: integer().notNull().default(0),
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		totalTokens: decimal().notNull().default("0"),
		// Upstream provider cost (`log.cost`), matching what the billing worker
		// accumulates into `provider_key.usage` — NOT billingCost, which carries
		// the plan/margin adjustments on what the org pays us. Cached responses
		// are logged with cost 0, so they contribute nothing here just as they are
		// skipped by the worker's counter.
		cost: real().notNull().default(0),
	},
	(table) => [
		// Named explicitly: the auto-generated name for a three-column unique on
		// this table is 74 characters, past Postgres' 63-byte identifier limit,
		// so it would be silently truncated and drift from the snapshot.
		unique("provider_key_hourly_stats_key_project_hour_unique").on(
			table.providerKeyId,
			table.projectId,
			table.hourTimestamp,
		),
		// Dashboard queries: one credential over a time range.
		index("provider_key_hourly_stats_key_id_hour_timestamp_idx").on(
			table.providerKeyId,
			table.hourTimestamp,
		),
		// Reverse lookup: every credential a project's traffic touched.
		index("provider_key_hourly_stats_project_id_hour_timestamp_idx").on(
			table.projectId,
			table.hourTimestamp,
		),
		index("provider_key_hourly_stats_hour_timestamp_idx").on(
			table.hourTimestamp,
		),
	],
);

// Calls the gateway makes for itself (content filter, request classifier, web
// search) per credential, hour and model. They write no `log` row with a
// providerKeyId, so providerKeyHourlyStats never includes them. Counted in Redis
// and added here by the worker (`flushInternalCredentialCalls`). Cost is
// not attributed to the credential here.
export const providerKeyInternalHourlyStats = snakeCase.table(
	"provider_key_internal_hourly_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		providerKeyId: text().notNull(),
		hourTimestamp: timestamp().notNull(),
		// Upstream model without the provider, which is the credential's.
		model: text().notNull(),
		requestCount: integer().notNull().default(0),
		clientErrorCount: integer().notNull().default(0),
		gatewayErrorCount: integer().notNull().default(0),
		upstreamErrorCount: integer().notNull().default(0),
	},
	(table) => [
		// Also serves the per-credential window reads.
		unique("provider_key_internal_hourly_stats_key_hour_model_unique").on(
			table.providerKeyId,
			table.hourTimestamp,
			table.model,
		),
	],
);

// API key hourly model statistics aggregation - model breakdown per API key per hour
export const apiKeyHourlyModelStats = snakeCase.table(
	"api_key_hourly_model_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		apiKeyId: text().notNull(),
		projectId: text().notNull(), // Denormalized for efficient queries
		hourTimestamp: timestamp().notNull(), // Start of the hour bucket
		usedModel: text().notNull(),
		usedProvider: text().notNull(),
		// Request counts
		requestCount: integer().notNull().default(0),
		errorCount: integer().notNull().default(0),
		cacheCount: integer().notNull().default(0),
		streamedCount: integer().notNull().default(0),
		nonStreamedCount: integer().notNull().default(0),
		// Unified finish reason counts
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		// Error type counts (subset of errorCount)
		clientErrorCount: integer().notNull().default(0),
		gatewayErrorCount: integer().notNull().default(0),
		upstreamErrorCount: integer().notNull().default(0),
		// Token counts
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		totalTokens: decimal().notNull().default("0"),
		reasoningTokens: decimal().notNull().default("0"),
		cachedTokens: decimal().notNull().default("0"),
		cacheWriteTokens: decimal().notNull().default("0"),
		// See project_hourly_stats: latency sums and their sample counts.
		totalDuration: bigint({ mode: "number" }).notNull().default(0),
		durationCount: integer().notNull().default(0),
		totalTimeToFirstToken: bigint({ mode: "number" }).notNull().default(0),
		timeToFirstTokenCount: integer().notNull().default(0),
		totalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		// Costs
		cost: real().notNull().default(0),
		inputCost: real().notNull().default(0),
		outputCost: real().notNull().default(0),
		requestCost: real().notNull().default(0),
		webSearchCost: real().notNull().default(0),
		dataStorageCost: real().notNull().default(0),
		discountSavings: real().notNull().default(0),
		imageInputCost: real().notNull().default(0),
		imageOutputCost: real().notNull().default(0),
		audioInputCost: real().notNull().default(0),
		audioOutputCost: real().notNull().default(0),
		videoOutputCost: real().notNull().default(0),
		cachedInputCost: real().notNull().default(0),
		cacheWriteInputCost: real().notNull().default(0),
		// Per-mode breakdowns
		creditsRequestCount: integer().notNull().default(0),
		apiKeysRequestCount: integer().notNull().default(0),
		creditsCost: real().notNull().default(0),
		apiKeysCost: real().notNull().default(0),
		creditsDataStorageCost: real().notNull().default(0),
		apiKeysDataStorageCost: real().notNull().default(0),
		...apiKeysModeColumns(),
	},
	(table) => [
		// Unique constraint for one record per api-key-hour-model-provider
		unique().on(
			table.apiKeyId,
			table.hourTimestamp,
			table.usedModel,
			table.usedProvider,
		),
		// Index for dashboard queries (api key + time range)
		index("api_key_hourly_model_stats_api_key_id_hour_timestamp_idx").on(
			table.apiKeyId,
			table.hourTimestamp,
		),
		// Index for project-level queries (all keys in a project)
		index("api_key_hourly_model_stats_project_id_hour_timestamp_idx").on(
			table.projectId,
			table.hourTimestamp,
		),
		// Index for worker refresh queries
		index("api_key_hourly_model_stats_hour_timestamp_idx").on(
			table.hourTimestamp,
		),
	],
);

// Per-key app usage remains available after request retention expires.
export const apiKeyHourlySourceStats = snakeCase.table(
	"api_key_hourly_source_stats",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		apiKeyId: text().notNull(),
		projectId: text().notNull(), // Denormalized for efficient queries
		hourTimestamp: timestamp().notNull(), // Start of the hour bucket
		source: text().notNull(),
		// Request counts
		requestCount: integer().notNull().default(0),
		errorCount: integer().notNull().default(0),
		cacheCount: integer().notNull().default(0),
		streamedCount: integer().notNull().default(0),
		nonStreamedCount: integer().notNull().default(0),
		// Unified finish reason counts
		completedCount: integer().notNull().default(0),
		lengthLimitCount: integer().notNull().default(0),
		contentFilterCount: integer().notNull().default(0),
		toolCallsCount: integer().notNull().default(0),
		canceledCount: integer().notNull().default(0),
		unknownFinishCount: integer().notNull().default(0),
		// Error type counts (subset of errorCount)
		clientErrorCount: integer().notNull().default(0),
		gatewayErrorCount: integer().notNull().default(0),
		upstreamErrorCount: integer().notNull().default(0),
		// Token counts
		inputTokens: decimal().notNull().default("0"),
		outputTokens: decimal().notNull().default("0"),
		totalTokens: decimal().notNull().default("0"),
		reasoningTokens: decimal().notNull().default("0"),
		cachedTokens: decimal().notNull().default("0"),
		cacheWriteTokens: decimal().notNull().default("0"),
		// See project_hourly_stats: latency sums and their sample counts.
		totalDuration: bigint({ mode: "number" }).notNull().default(0),
		durationCount: integer().notNull().default(0),
		totalTimeToFirstToken: bigint({ mode: "number" }).notNull().default(0),
		timeToFirstTokenCount: integer().notNull().default(0),
		totalTimeToFirstReasoningToken: bigint({ mode: "number" })
			.notNull()
			.default(0),
		timeToFirstReasoningTokenCount: integer().notNull().default(0),
		// Costs
		cost: real().notNull().default(0),
		inputCost: real().notNull().default(0),
		outputCost: real().notNull().default(0),
		requestCost: real().notNull().default(0),
		webSearchCost: real().notNull().default(0),
		dataStorageCost: real().notNull().default(0),
		discountSavings: real().notNull().default(0),
		imageInputCost: real().notNull().default(0),
		imageOutputCost: real().notNull().default(0),
		audioInputCost: real().notNull().default(0),
		audioOutputCost: real().notNull().default(0),
		videoOutputCost: real().notNull().default(0),
		cachedInputCost: real().notNull().default(0),
		cacheWriteInputCost: real().notNull().default(0),
		// Per-mode breakdowns
		creditsRequestCount: integer().notNull().default(0),
		apiKeysRequestCount: integer().notNull().default(0),
		creditsCost: real().notNull().default(0),
		apiKeysCost: real().notNull().default(0),
		creditsDataStorageCost: real().notNull().default(0),
		apiKeysDataStorageCost: real().notNull().default(0),
	},
	(table) => [
		// Unique constraint for one record per api-key-hour-source
		unique().on(table.apiKeyId, table.hourTimestamp, table.source),
		// Index for dashboard queries (api key + time range)
		index("api_key_hourly_source_stats_api_key_id_hour_timestamp_idx").on(
			table.apiKeyId,
			table.hourTimestamp,
		),
		// Index for project-level queries (all keys in a project)
		index("api_key_hourly_source_stats_project_id_hour_timestamp_idx").on(
			table.projectId,
			table.hourTimestamp,
		),
		// Index for worker refresh queries
		index("api_key_hourly_source_stats_hour_timestamp_idx").on(
			table.hourTimestamp,
		),
	],
);

// Dimensions the global stats tables are keyed on in addition to the day
// bucket and the model/source. Both carry an "unknown" member: rows written
// before these columns existed keep it, and it is also the fallback for
// requests whose organization row no longer exists.
export const GLOBAL_STATS_USED_MODES = [
	"credits",
	"api-keys",
	"unknown",
] as const;
export type GlobalStatsUsedMode = (typeof GLOBAL_STATS_USED_MODES)[number];

export const GLOBAL_STATS_ORG_KINDS = [
	"default",
	"devpass",
	"chat",
	"unknown",
] as const;
export type GlobalStatsOrgKind = (typeof GLOBAL_STATS_ORG_KINDS)[number];

// Global model statistics — cross-org, cross-project aggregation by model.
// Rows are day-bucketed (`dayTimestamp`); the worker can update them at any
// cadence via the configurable bucket size.
const globalModelStatsColumns = () => ({
	id: text().primaryKey().notNull().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	usedModel: text().notNull(),
	usedProvider: text().notNull(),
	// Billing mode the request was actually served under (log.usedMode).
	// "unknown" on rows aggregated before this column existed.
	usedMode: text({ enum: GLOBAL_STATS_USED_MODES })
		.notNull()
		.default("unknown"),
	// organization.kind at aggregation time. "unknown" on rows aggregated
	// before this column existed and on requests whose organization row is
	// gone. Stored verbatim ("default" is labelled PAYG in the admin UI).
	orgKind: text({ enum: GLOBAL_STATS_ORG_KINDS }).notNull().default("unknown"),
	// Request counts
	requestCount: integer().notNull().default(0),
	errorCount: integer().notNull().default(0),
	cacheCount: integer().notNull().default(0),
	streamedCount: integer().notNull().default(0),
	nonStreamedCount: integer().notNull().default(0),
	// Unified finish reason counts
	completedCount: integer().notNull().default(0),
	lengthLimitCount: integer().notNull().default(0),
	contentFilterCount: integer().notNull().default(0),
	toolCallsCount: integer().notNull().default(0),
	canceledCount: integer().notNull().default(0),
	unknownFinishCount: integer().notNull().default(0),
	// Error type counts (subset of errorCount)
	clientErrorCount: integer().notNull().default(0),
	gatewayErrorCount: integer().notNull().default(0),
	upstreamErrorCount: integer().notNull().default(0),
	// Token counts
	inputTokens: decimal().notNull().default("0"),
	outputTokens: decimal().notNull().default("0"),
	totalTokens: decimal().notNull().default("0"),
	reasoningTokens: decimal().notNull().default("0"),
	cachedTokens: decimal().notNull().default("0"),
	cacheWriteTokens: decimal().notNull().default("0"),
	// Costs
	cost: real().notNull().default(0),
	inputCost: real().notNull().default(0),
	outputCost: real().notNull().default(0),
	requestCost: real().notNull().default(0),
	webSearchCost: real().notNull().default(0),
	dataStorageCost: real().notNull().default(0),
	discountSavings: real().notNull().default(0),
	imageInputCost: real().notNull().default(0),
	imageOutputCost: real().notNull().default(0),
	audioInputCost: real().notNull().default(0),
	audioOutputCost: real().notNull().default(0),
	videoOutputCost: real().notNull().default(0),
	cachedInputCost: real().notNull().default(0),
	cacheWriteInputCost: real().notNull().default(0),
	// Gateway margin earned on Airside-carrier traffic:
	// SUM(log.cost * log.providerMarginPercent) for credits-mode, non-cached
	// requests. 0 for providers without routing settings.
	providerMarginAmount: real().notNull().default(0),
});

export const globalModelStats = snakeCase.table(
	"global_model_stats",
	{
		...globalModelStatsColumns(),
		dayTimestamp: timestamp().notNull(),
	},
	(table) => [
		// usedMode/orgKind are part of the key: every metric is therefore
		// per-mode and per-kind, and blended totals are a plain SUM.
		unique().on(
			table.dayTimestamp,
			table.usedModel,
			table.usedProvider,
			table.usedMode,
			table.orgKind,
		),
		index("global_model_stats_day_timestamp_idx").on(table.dayTimestamp),
		index("global_model_stats_provider_margin_idx").on(
			table.usedProvider,
			table.usedMode,
			table.dayTimestamp,
			table.providerMarginAmount,
		),
		index("global_model_stats_used_model_day_timestamp_idx").on(
			table.usedModel,
			table.dayTimestamp,
		),
		index("global_model_stats_p_m_time_idx").on(
			table.usedProvider,
			table.usedModel,
			table.dayTimestamp,
		),
	],
);

// Global source statistics — cross-org, cross-project aggregation by x-source header.
const globalSourceStatsColumns = () => ({
	id: text().primaryKey().notNull().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	// NULL log.source rows are stored under the literal 'unknown' so the
	// unique constraint and onConflictDoUpdate target stay valid.
	source: text().notNull(),
	// See globalModelStats for the semantics of these two dimensions.
	usedMode: text({ enum: GLOBAL_STATS_USED_MODES })
		.notNull()
		.default("unknown"),
	orgKind: text({ enum: GLOBAL_STATS_ORG_KINDS }).notNull().default("unknown"),
	// Request counts
	requestCount: integer().notNull().default(0),
	errorCount: integer().notNull().default(0),
	cacheCount: integer().notNull().default(0),
	streamedCount: integer().notNull().default(0),
	nonStreamedCount: integer().notNull().default(0),
	// Unified finish reason counts
	completedCount: integer().notNull().default(0),
	lengthLimitCount: integer().notNull().default(0),
	contentFilterCount: integer().notNull().default(0),
	toolCallsCount: integer().notNull().default(0),
	canceledCount: integer().notNull().default(0),
	unknownFinishCount: integer().notNull().default(0),
	// Error type counts (subset of errorCount)
	clientErrorCount: integer().notNull().default(0),
	gatewayErrorCount: integer().notNull().default(0),
	upstreamErrorCount: integer().notNull().default(0),
	// Token counts
	inputTokens: decimal().notNull().default("0"),
	outputTokens: decimal().notNull().default("0"),
	totalTokens: decimal().notNull().default("0"),
	reasoningTokens: decimal().notNull().default("0"),
	cachedTokens: decimal().notNull().default("0"),
	cacheWriteTokens: decimal().notNull().default("0"),
	// Costs
	cost: real().notNull().default(0),
	inputCost: real().notNull().default(0),
	outputCost: real().notNull().default(0),
	requestCost: real().notNull().default(0),
	webSearchCost: real().notNull().default(0),
	dataStorageCost: real().notNull().default(0),
	discountSavings: real().notNull().default(0),
	imageInputCost: real().notNull().default(0),
	imageOutputCost: real().notNull().default(0),
	audioInputCost: real().notNull().default(0),
	audioOutputCost: real().notNull().default(0),
	videoOutputCost: real().notNull().default(0),
	cachedInputCost: real().notNull().default(0),
	cacheWriteInputCost: real().notNull().default(0),
});

export const globalSourceStats = snakeCase.table(
	"global_source_stats",
	{
		...globalSourceStatsColumns(),
		dayTimestamp: timestamp().notNull(),
	},
	(table) => [
		unique().on(
			table.dayTimestamp,
			table.source,
			table.usedMode,
			table.orgKind,
		),
		index("global_source_stats_day_timestamp_idx").on(table.dayTimestamp),
		index("global_source_stats_source_day_timestamp_idx").on(
			table.source,
			table.dayTimestamp,
		),
	],
);

// Global per-credential model statistics — the model breakdown of
// globalModelStats split by the provider key that served each request. Only
// rows with a non-null `log.providerKeyId` land here (see
// providerKeyHourlyStats), so summing this table never reproduces the global
// totals; it answers "which models did this credential serve, at what cost".
const globalProviderKeyModelStatsColumns = () => ({
	id: text().primaryKey().notNull().$defaultFn(shortid),
	createdAt: timestamp().notNull().defaultNow(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
	providerKeyId: text().notNull(),
	usedModel: text().notNull(),
	usedProvider: text().notNull(),
	// See globalModelStats for the semantics of these two dimensions.
	usedMode: text({ enum: GLOBAL_STATS_USED_MODES })
		.notNull()
		.default("unknown"),
	orgKind: text({ enum: GLOBAL_STATS_ORG_KINDS }).notNull().default("unknown"),
	// Request counts
	requestCount: integer().notNull().default(0),
	errorCount: integer().notNull().default(0),
	cacheCount: integer().notNull().default(0),
	streamedCount: integer().notNull().default(0),
	nonStreamedCount: integer().notNull().default(0),
	// Unified finish reason counts
	completedCount: integer().notNull().default(0),
	lengthLimitCount: integer().notNull().default(0),
	contentFilterCount: integer().notNull().default(0),
	toolCallsCount: integer().notNull().default(0),
	canceledCount: integer().notNull().default(0),
	unknownFinishCount: integer().notNull().default(0),
	// Error type counts (subset of errorCount)
	clientErrorCount: integer().notNull().default(0),
	gatewayErrorCount: integer().notNull().default(0),
	upstreamErrorCount: integer().notNull().default(0),
	// Token counts
	inputTokens: decimal().notNull().default("0"),
	outputTokens: decimal().notNull().default("0"),
	totalTokens: decimal().notNull().default("0"),
	reasoningTokens: decimal().notNull().default("0"),
	cachedTokens: decimal().notNull().default("0"),
	cacheWriteTokens: decimal().notNull().default("0"),
	// Costs
	cost: real().notNull().default(0),
	inputCost: real().notNull().default(0),
	outputCost: real().notNull().default(0),
	requestCost: real().notNull().default(0),
	webSearchCost: real().notNull().default(0),
	dataStorageCost: real().notNull().default(0),
	discountSavings: real().notNull().default(0),
	imageInputCost: real().notNull().default(0),
	imageOutputCost: real().notNull().default(0),
	audioInputCost: real().notNull().default(0),
	audioOutputCost: real().notNull().default(0),
	videoOutputCost: real().notNull().default(0),
	cachedInputCost: real().notNull().default(0),
	cacheWriteInputCost: real().notNull().default(0),
});

export const globalProviderKeyModelStats = snakeCase.table(
	"global_provider_key_model_stats",
	{
		...globalProviderKeyModelStatsColumns(),
		dayTimestamp: timestamp().notNull(),
	},
	(table) => [
		// Named explicitly: the auto-generated six-column name exceeds Postgres'
		// 63-byte identifier limit.
		unique("global_provider_key_model_stats_day_key_model_unique").on(
			table.dayTimestamp,
			table.providerKeyId,
			table.usedModel,
			table.usedProvider,
			table.usedMode,
			table.orgKind,
		),
		index("global_provider_key_model_stats_day_timestamp_idx").on(
			table.dayTimestamp,
		),
		index("global_provider_key_model_stats_key_day_idx").on(
			table.providerKeyId,
			table.dayTimestamp,
		),
	],
);

// Independent cursors for global stats ("singleton") and provider-key model
// stats ("provider-key-model"), so adding a rollup cannot skip its history.
// `lastProcessedHour` is the last UTC bucket that has been folded into the
// daily stats. `lastSafetyNetDay` is the most recent UTC day that has been
// fully recomputed by the safety-net pass.
export const globalAggregationState = snakeCase.table(
	"global_aggregation_state",
	{
		id: text().primaryKey().notNull().default("singleton"),
		lastProcessedHour: timestamp(),
		lastSafetyNetDay: timestamp(),
		// Exclusive upper bound for one-off backfills that walk hours forward.
		targetHour: timestamp(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
);

// Daily per-org counters of rejected requests/charges due to the anti-abuse
// limits (endpoint RPM, USD spend caps, top-up velocity). Written by the
// worker from Redis-buffered increments; read by the admin dashboard so we
// can see who is hitting which limits and how hard.
export const orgLimitHitDaily = snakeCase.table(
	"org_limit_hit_daily",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		// Also serves as "last time hits were flushed for this bucket".
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		day: timestamp().notNull(), // UTC midnight of the bucket
		limitType: text({
			enum: [
				"rpm",
				"spend_cap_daily",
				"spend_cap_monthly",
				"topup_velocity",
				"concurrency",
				"inflight_spend",
			],
		}).notNull(),
		// PATH_RATE_LIMITS key for rpm hits; "" for the other limit types
		// (empty string, not null, so the unique constraint covers it).
		endpointKey: text().notNull().default(""),
		hitCount: integer().notNull().default(0),
		// Gross USD of rejected top-up attempts; 0 for other limit types.
		blockedUsd: decimal().notNull().default("0"),
	},
	(table) => [
		unique().on(
			table.organizationId,
			table.day,
			table.limitType,
			table.endpointKey,
		),
		index("org_limit_hit_daily_day_idx").on(table.day),
	],
);

export const organizationSkill = snakeCase.table(
	"organization_skill",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text().notNull(),
		description: text().notNull(),
		content: text().notNull(),
		files: jsonb()
			.notNull()
			.$type<
				{ path: string; content: string; encoding?: "utf-8" | "base64" }[]
			>()
			.default([]),
		enabled: boolean().notNull().default(true),
	},
	(table) => [
		uniqueIndex("organization_skill_org_name_unique").on(
			table.organizationId,
			table.name,
		),
	],
);

export const skill = snakeCase.table(
	"skill",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		name: text().notNull(),
		description: text().notNull(),
		instructions: text().notNull(),
		enabled: boolean().notNull().default(true),
	},
	(table) => [index("skill_user_id_idx").on(table.userId)],
);

export const playgroundImageHistory = snakeCase.table(
	"playground_image_history",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Organization context the generation was created under. Null means the
		// default "Chat plan" context. Used to separate history per organization.
		organizationId: text().references(() => organization.id, {
			onDelete: "set null",
		}),
		prompt: text().notNull(),
		inputImages: jsonb().$type<{ dataUrl: string; mediaType: string }[]>(),
		models: jsonb().notNull().$type<
			{
				modelId: string;
				modelName: string;
				images: { base64: string; mediaType: string }[];
				error?: string;
			}[]
		>(),
	},
	(table) => [index("playground_image_history_user_id_idx").on(table.userId)],
);

export const playgroundAudioHistory = snakeCase.table(
	"playground_audio_history",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Organization context the generation was created under. Null means the
		// default "Chat plan" context. Used to separate history per organization.
		organizationId: text().references(() => organization.id, {
			onDelete: "set null",
		}),
		prompt: text().notNull(),
		voice: text(),
		models: jsonb().notNull().$type<
			{
				modelId: string;
				modelName: string;
				audio: { base64: string; mediaType: string } | null;
				cost?: number;
				voice?: string;
				error?: string;
			}[]
		>(),
	},
	(table) => [index("playground_audio_history_user_id_idx").on(table.userId)],
);

export const playgroundDecisionHistory = snakeCase.table(
	"playground_decision_history",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Organization context the run was created under. Null means the
		// default "Chat plan" context. Used to separate history per organization.
		organizationId: text().references(() => organization.id, {
			onDelete: "set null",
		}),
		// The evaluated text. Renames change `title`, never the input.
		prompt: text().notNull(),
		title: text(),
		inputImages: jsonb().$type<DecisionInputImage[]>(),
		questions: jsonb().notNull().$type<DecisionQuestion[]>(),
		models: jsonb().notNull().$type<
			{
				modelId: string;
				modelName: string;
				answers: DecisionAnswer[] | null;
				usage?: DecisionUsage | null;
				error?: string;
			}[]
		>(),
	},
	(table) => [
		index("playground_decision_history_user_id_idx").on(table.userId),
	],
);

export const playgroundVideoHistory = snakeCase.table(
	"playground_video_history",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Organization context the generation was created under. Null means the
		// default "Chat plan" context. Used to separate history per organization.
		organizationId: text().references(() => organization.id, {
			onDelete: "set null",
		}),
		prompt: text().notNull(),
		frameInputs: jsonb().$type<{
			start: { dataUrl: string; mediaType: string } | null;
			end: { dataUrl: string; mediaType: string } | null;
		}>(),
		referenceImages: jsonb().$type<{ dataUrl: string; mediaType: string }[]>(),
		models: jsonb().notNull().$type<
			{
				modelId: string;
				modelName: string;
				jobId: string | null;
				videoUrl: string | null;
				expiresAt?: number | null;
				error?: string;
			}[]
		>(),
	},
	(table) => [index("playground_video_history_user_id_idx").on(table.userId)],
);

// Append-only ledger of Lounge gamification points. Totals, levels, and
// streaks are derived from this table at read time.
export const loungePointEvent = snakeCase.table(
	"lounge_point_event",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		kind: text()
			.notNull()
			.$type<
				| "chat_message"
				| "chat_created"
				| "image_generation"
				| "video_generation"
				| "audio_generation"
				| "decision_run"
				| "sandbox_escape"
			>(),
		points: integer().notNull(),
	},
	(table) => [
		index("lounge_point_event_user_id_created_at_idx").on(
			table.userId,
			table.createdAt,
		),
	],
);

// Completed Sandbox Escape runs. Rows are written only after the API replays
// the submitted move list against the level's deterministic engine, so `steps`,
// `outcome`, and `score` are derived server-side rather than trusted from the
// browser. `moves` is kept so any run can be re-verified or replayed later.
export const sandboxEscapeRun = snakeCase.table(
	"sandbox_escape_run",
	{
		id: text().primaryKey().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Organization the run was billed to. Null means the default Chat
		// organization, matching the rest of the playground history tables.
		organizationId: text().references(() => organization.id, {
			onDelete: "set null",
		}),
		levelId: integer().notNull(),
		// The model string the player picked, e.g. "openai/gpt-5-mini".
		model: text().notNull(),
		// What actually served the run once routing resolved, when known.
		usedModel: text(),
		usedProvider: text(),
		outcome: text().notNull().$type<"escaped" | "terminated" | "timeout">(),
		steps: integer().notNull(),
		par: integer().notNull(),
		score: integer().notNull().default(0),
		moves: jsonb().notNull().$type<string[]>(),
		promptTokens: integer().notNull().default(0),
		completionTokens: integer().notNull().default(0),
		cost: real().notNull().default(0),
		durationMs: integer().notNull().default(0),
	},
	(table) => [
		index("sandbox_escape_run_level_id_idx").on(table.levelId),
		index("sandbox_escape_run_model_idx").on(table.model),
		index("sandbox_escape_run_user_id_idx").on(table.userId),
		index("sandbox_escape_run_created_at_idx").on(table.createdAt),
	],
);

// Transcript history for playground realtime voice calls. The gateway
// deliberately does not persist realtime conversation content (see
// apps/gateway/src/realtime/billing.ts), so the playground stores the
// transcript its own client assembled, scoped to the user who spoke it.
export const playgroundRealtimeHistory = snakeCase.table(
	"playground_realtime_history",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Organization context the call was placed under. Null means the
		// default "Chat plan" context. Used to separate history per organization.
		organizationId: text().references(() => organization.id, {
			onDelete: "set null",
		}),
		title: text().notNull(),
		model: text().notNull(),
		voice: text(),
		durationSeconds: integer().notNull().default(0),
		transcript: jsonb().notNull().$type<
			{
				role: "user" | "assistant";
				text: string;
				status: "partial" | "final" | "interrupted";
				timestamp: number;
				// Assistant speech for the turn, retained so it can be replayed.
				audio?: { base64: string; mediaType: "audio/wav" };
			}[]
		>(),
		usage: jsonb().$type<{
			responses: number;
			inputTokens: number;
			outputTokens: number;
			totalTokens: number;
			audioInputTokens: number;
			audioOutputTokens: number;
		}>(),
	},
	(table) => [
		index("playground_realtime_history_user_id_idx").on(table.userId),
	],
);

export const organizationNotificationChannelKinds = ["slack"] as const;
export type OrganizationNotificationChannelKind =
	(typeof organizationNotificationChannelKinds)[number];

export interface ComplianceAlertSettings {
	inApp: boolean;
	email: boolean;
	channels: OrganizationNotificationChannelKind[];
	downgrades: boolean;
	/** Lowest role that receives alerts; higher roles are always included. */
	recipientAudience: AlertAudience;
}

export const notificationModelScopes = ["all", "selected", "used"] as const;
export type NotificationModelScope = (typeof notificationModelScopes)[number];

export const notificationPreference = snakeCase.table(
	"notification_preference",
	{
		id: text().primaryKey().$defaultFn(shortid),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		type: text({ enum: notificationTypes }).notNull(),
		inApp: boolean().notNull().default(false),
		email: boolean().notNull().default(false),
		budgetThreshold: integer().notNull().default(80),
		// Which models `model_price_change` alerts cover; unused by other types.
		modelScope: text({ enum: notificationModelScopes })
			.notNull()
			.default("used"),
		modelIds: json().$type<string[]>().notNull().default([]),
		// `provider_issue` only: error-rate window, threshold, and how recently
		// the mapping must have been used to be covered.
		issueWindowMinutes: integer().notNull().default(15),
		issueErrorRatePercent: integer().notNull().default(30),
		issueUsageHours: integer().notNull().default(4),
	},
	(table) => [unique().on(table.userId, table.type)],
);

export const notification = snakeCase.table(
	"notification",
	{
		id: text().primaryKey().$defaultFn(shortid),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		// Null for organization-scoped alerts, which set organizationId instead.
		projectId: text().references(() => project.id, { onDelete: "cascade" }),
		organizationId: text().references(() => organization.id, {
			onDelete: "cascade",
		}),
		apiKeyId: text().references(() => apiKey.id, { onDelete: "cascade" }),
		type: text({ enum: notificationTypes }).notNull(),
		eventKey: text().notNull(),
		title: text().notNull(),
		message: text().notNull(),
		href: text().notNull(),
		inApp: boolean().notNull(),
		email: boolean().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		readAt: timestamp(),
		emailSentAt: timestamp(),
	},
	(table) => [
		unique().on(table.userId, table.eventKey),
		index("notification_user_created_idx").on(table.userId, table.createdAt),
		index("notification_pending_email_idx")
			.on(table.createdAt)
			.where(sql`${table.email} = true AND ${table.emailSentAt} IS NULL`),
	],
);

// Org-wide delivery targets (e.g. a Slack incoming webhook). `config` is
// encrypted with the provider-key keyring.
export const organizationNotificationChannel = snakeCase.table(
	"organization_notification_channel",
	{
		id: text().primaryKey().$defaultFn(shortid),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		kind: text({ enum: organizationNotificationChannelKinds }).notNull(),
		config: text().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [unique().on(table.organizationId, table.kind)],
);

// One org-level event; fanned out to recipients' `notification` rows and to
// one `organization_alert_delivery` per enabled channel.
export const organizationAlert = snakeCase.table(
	"organization_alert",
	{
		id: text().primaryKey().$defaultFn(shortid),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		type: text({ enum: notificationTypes }).notNull(),
		eventKey: text().notNull(),
		title: text().notNull(),
		message: text().notNull(),
		href: text().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [unique().on(table.organizationId, table.eventKey)],
);

export const organizationAlertDelivery = snakeCase.table(
	"organization_alert_delivery",
	{
		id: text().primaryKey().$defaultFn(shortid),
		alertId: text()
			.notNull()
			.references(() => organizationAlert.id, { onDelete: "cascade" }),
		kind: text({ enum: organizationNotificationChannelKinds }).notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		sentAt: timestamp(),
		attempts: integer().notNull().default(0),
		lastError: text(),
	},
	(table) => [
		unique().on(table.alertId, table.kind),
		index("organization_alert_delivery_pending_idx")
			.on(table.createdAt)
			.where(sql`${table.sentAt} IS NULL`),
	],
);

// A model an organization wants to hear about once it becomes usable under
// its compliance policy. `availableAt` is null while the model is blocked.
export const modelAvailabilityWatch = snakeCase.table(
	"model_availability_watch",
	{
		id: text().primaryKey().$defaultFn(shortid),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		modelId: text().notNull(),
		createdByUserId: text().references(() => user.id, {
			onDelete: "set null",
		}),
		availableAt: timestamp(),
		// Start of the current blocked period; scopes the availability alert.
		armedAt: timestamp().notNull().defaultNow(),
		createdAt: timestamp().notNull().defaultNow(),
	},
	(table) => [unique().on(table.organizationId, table.modelId)],
);

// Last-seen compliance verdict per provider, used to detect providers that
// stop meeting an organization's policy without the policy itself changing.
export const complianceProviderState = snakeCase.table(
	"compliance_provider_state",
	{
		id: text().primaryKey().$defaultFn(shortid),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		providerId: text().notNull(),
		compliant: boolean().notNull(),
		failures: json().$type<string[]>().notNull(),
		policyHash: text().notNull(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [unique().on(table.organizationId, table.providerId)],
);

// Last prices seen per mapping, so the worker can detect price changes.
export const modelPriceState = snakeCase.table("model_price_state", {
	mappingId: text()
		.primaryKey()
		.references(() => modelProviderMapping.id, { onDelete: "cascade" }),
	prices: json().$type<Record<string, string | null>>().notNull(),
	updatedAt: timestamp()
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date()),
});

// One row per newsletter issue the worker handled, so each is drafted once.
export const newsletterIssue = snakeCase.table("newsletter_issue", {
	// The issue kind and the first day it does not cover: new-models:2026-11-16.
	id: text().primaryKey(),
	createdAt: timestamp().notNull().defaultNow(),
	// The Resend broadcast draft; null when the period had nothing to announce.
	broadcastId: text(),
});

export const loungeConnection = snakeCase.table(
	"lounge_connection",
	{
		id: text().primaryKey().$defaultFn(shortid),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		connectorId: text().notNull(),
		credentials: text().notNull(),
		enabled: boolean().notNull().default(true),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		uniqueIndex("lounge_connection_user_connector_idx").on(
			table.userId,
			table.connectorId,
		),
	],
);

export const loungeConnectorAuthorization = snakeCase.table(
	"lounge_connector_authorization",
	{
		id: text().primaryKey(),
		userId: text()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		sessionId: text().notNull(),
		consumed: boolean().notNull().default(false),
		connectorId: text().notNull(),
		credentials: text().notNull(),
		expiresAt: timestamp().notNull(),
	},
	(table) => [
		index("lounge_connector_authorization_user_idx").on(table.userId),
		index("lounge_connector_authorization_expiry_idx").on(table.expiresAt),
	],
);

export interface BenchmarkRunTargetSummary {
	targetId: string;
	displayName: string;
	mapping: string;
	source: "airside" | "catalogue";
}

export const benchmarkRun = snakeCase.table(
	"benchmark_run",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		requestedBy: text().references(() => user.id, { onDelete: "set null" }),
		modelId: text().notNull(),
		// Mapping selectors exactly as submitted, e.g. ["openai", "vertex:us"].
		// Empty means every active mapping of the model.
		mappings: json().$type<string[]>().notNull().default([]),
		profile: text({ enum: ["smoke", "standard", "coding", "load"] })
			.notNull()
			.default("smoke"),
		budgetMs: integer().notNull().default(120000),
		timeoutMs: integer().notNull().default(60000),
		runs: integer(),
		seed: integer().notNull().default(1),
		status: text({
			enum: ["queued", "running", "completed", "failed", "canceled"],
		})
			.notNull()
			.default("queued"),
		attempts: integer().notNull().default(0),
		startedAt: timestamp(),
		completedAt: timestamp(),
		targets: json().$type<BenchmarkRunTargetSummary[]>(),
		// The rendered BenchmarkResult with per-trial response bodies stripped;
		// full transcripts would be megabytes per run.
		result: jsonb().$type<Record<string, unknown>>(),
		error: text(),
	},
	(table) => [
		index("benchmark_run_queue_idx").on(table.status, table.createdAt),
		index("benchmark_run_model_idx").on(table.modelId, table.createdAt),
	],
);

export interface PromptMessage {
	role: "system" | "user" | "assistant" | "developer";
	content: string;
}

export interface PromptParameters {
	temperature?: number;
	top_p?: number;
	max_tokens?: number;
	frequency_penalty?: number;
	presence_penalty?: number;
	reasoning_effort?: string;
}

// Versioned prompt templates, referenced from requests by `prompt.id`.
export const prompt = snakeCase.table(
	"prompt",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		name: text().notNull(),
		description: text(),
		latestVersion: integer().notNull().default(0),
	},
	(table) => [unique().on(table.projectId, table.name)],
);

export const promptVersion = snakeCase.table(
	"prompt_version",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		promptId: text()
			.notNull()
			.references(() => prompt.id, { onDelete: "cascade" }),
		version: integer().notNull(),
		messages: jsonb().$type<PromptMessage[]>().notNull(),
		model: text(),
		parameters: jsonb().$type<PromptParameters>().notNull().default({}),
		variables: jsonb().$type<string[]>().notNull().default([]),
		commitMessage: text(),
		createdBy: text().references(() => user.id, { onDelete: "set null" }),
	},
	(table) => [unique().on(table.promptId, table.version)],
);

// Named pointers at a version (`production`, `staging`, ...). A request that
// pins no version resolves one; `latest` is implicit and never stored.
export const promptLabel = snakeCase.table(
	"prompt_label",
	{
		id: text().primaryKey().notNull().$defaultFn(shortid),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		promptId: text()
			.notNull()
			.references(() => prompt.id, { onDelete: "cascade" }),
		label: text().notNull(),
		version: integer().notNull(),
	},
	(table) => [unique().on(table.promptId, table.label)],
);

export const globalHourlyModelStats = snakeCase.table(
	"global_hourly_model_stats",
	{
		...globalModelStatsColumns(),
		hourTimestamp: timestamp().notNull(),
	},
	(table) => [
		unique().on(
			table.hourTimestamp,
			table.usedModel,
			table.usedProvider,
			table.usedMode,
			table.orgKind,
		),
		index("global_hourly_model_stats_hour_idx").on(table.hourTimestamp),
	],
);

export const globalHourlySourceStats = snakeCase.table(
	"global_hourly_source_stats",
	{
		...globalSourceStatsColumns(),
		hourTimestamp: timestamp().notNull(),
	},
	(table) => [
		unique().on(
			table.hourTimestamp,
			table.source,
			table.usedMode,
			table.orgKind,
		),
		index("global_hourly_source_stats_hour_idx").on(table.hourTimestamp),
	],
);

export const globalHourlyProviderKeyModelStats = snakeCase.table(
	"global_hourly_provider_key_model_stats",
	{
		...globalProviderKeyModelStatsColumns(),
		hourTimestamp: timestamp().notNull(),
	},
	(table) => [
		unique().on(
			table.hourTimestamp,
			table.providerKeyId,
			table.usedModel,
			table.usedProvider,
			table.usedMode,
			table.orgKind,
		),
		index("global_hourly_provider_key_model_stats_hour_idx").on(
			table.hourTimestamp,
		),
	],
);

// Mirrors BATCH_ENDPOINTS in @llmgateway/models; schema.ts only takes types
// from the catalogue.
const BATCH_ENDPOINTS = [
	"/v1/chat/completions",
	"/v1/responses",
	"/v1/embeddings",
] as const;

export const BATCH_STATUSES = [
	"validating",
	"failed",
	"in_progress",
	"finalizing",
	"completed",
	"expired",
	"cancelling",
	"cancelled",
] as const;

export type BatchStatus = (typeof BATCH_STATUSES)[number];

export interface BatchError {
	code: string;
	message: string;
	param?: string | null;
	line?: number | null;
}

// Files uploaded for, or produced by, the OpenAI-compatible Batch API.
// Uploaded files hold their JSONL in `content`; output and error files are
// rendered from batch_request rows of `batchId`.
export const batchFile = snakeCase.table(
	"batch_file",
	{
		id: text().primaryKey().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		apiKeyId: text().references(() => apiKey.id, { onDelete: "set null" }),
		purpose: text({ enum: ["batch", "batch_output", "batch_error"] }).notNull(),
		filename: text().notNull(),
		bytes: integer().notNull(),
		content: text(),
		batchId: text(),
		expiresAt: timestamp().notNull(),
	},
	(table) => [
		index("batch_file_project_id_created_at_idx").on(
			table.projectId,
			table.createdAt,
		),
		index("batch_file_expires_at_idx").on(table.expiresAt),
	],
);

export const batch = snakeCase.table(
	"batch",
	{
		id: text().primaryKey().notNull(),
		createdAt: timestamp().notNull().defaultNow(),
		updatedAt: timestamp()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
		organizationId: text()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text()
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		apiKeyId: text().references(() => apiKey.id, { onDelete: "set null" }),
		endpoint: text({ enum: BATCH_ENDPOINTS }).notNull(),
		inputFileId: text().notNull(),
		completionWindow: text().notNull().default("24h"),
		status: text({ enum: BATCH_STATUSES }).notNull().default("validating"),
		metadata: jsonb().$type<Record<string, string>>(),
		errors: jsonb().$type<BatchError[]>(),
		outputFileId: text(),
		errorFileId: text(),
		requestTotal: integer().notNull().default(0),
		requestCompleted: integer().notNull().default(0),
		requestFailed: integer().notNull().default(0),
		// Trusted client IP of the creating request, replayed on each upstream
		// call so API key IP rules apply to batch traffic.
		clientIp: text(),
		claimedUntil: timestamp(),
		inProgressAt: timestamp(),
		finalizingAt: timestamp(),
		completedAt: timestamp(),
		failedAt: timestamp(),
		expiredAt: timestamp(),
		cancellingAt: timestamp(),
		cancelledAt: timestamp(),
		expiresAt: timestamp().notNull(),
	},
	(table) => [
		index("batch_project_id_created_at_idx").on(
			table.projectId,
			table.createdAt,
		),
		index("batch_active_status_idx")
			.on(table.status)
			.where(
				sql`${table.status} in ('validating', 'in_progress', 'finalizing', 'cancelling')`,
			),
		// Retention cleanup of finished batches.
		index("batch_finished_updated_at_idx")
			.on(table.updatedAt)
			.where(
				sql`${table.status} in ('completed', 'failed', 'expired', 'cancelled')`,
			),
	],
);

// The bearer token that created a batch, encrypted with the provider-key
// keyring. The gateway stores only token hashes, so the worker needs it to call
// the gateway as the key. Deleted when the batch reaches a terminal state or
// its key is disabled, deleted or rolled.
export const batchCredential = snakeCase.table("batch_credential", {
	batchId: text()
		.primaryKey()
		.notNull()
		.references(() => batch.id, { onDelete: "cascade" }),
	createdAt: timestamp().notNull().defaultNow(),
	apiKeyId: text()
		.notNull()
		.references(() => apiKey.id, { onDelete: "cascade" }),
	encryptedToken: text().notNull(),
});

export const batchRequest = snakeCase.table(
	"batch_request",
	{
		id: text().primaryKey().notNull(),
		batchId: text()
			.notNull()
			.references(() => batch.id, { onDelete: "cascade" }),
		lineNumber: integer().notNull(),
		customId: text().notNull(),
		body: text().notNull(),
		status: text({
			enum: [
				"pending",
				"in_progress",
				"completed",
				"failed",
				"cancelled",
				"expired",
			],
		})
			.notNull()
			.default("pending"),
		attempts: integer().notNull().default(0),
		nextAttemptAt: timestamp().notNull().defaultNow(),
		claimedUntil: timestamp(),
		responseStatus: integer(),
		// Raw upstream response body, kept verbatim for the output file.
		responseBody: text(),
		requestId: text(),
		error: jsonb().$type<BatchError>(),
		completedAt: timestamp(),
	},
	(table) => [
		unique().on(table.batchId, table.customId),
		index("batch_request_batch_id_line_number_idx").on(
			table.batchId,
			table.lineNumber,
		),
		index("batch_request_batch_id_status_idx").on(table.batchId, table.status),
		index("batch_request_pending_idx")
			.on(table.batchId, table.nextAttemptAt)
			.where(sql`${table.status} = 'pending'`),
		index("batch_request_in_progress_idx")
			.on(table.claimedUntil)
			.where(sql`${table.status} = 'in_progress'`),
	],
);
