import { z } from "zod";

import type { tables } from "./index.js";
import type { IamRuleType } from "./schema.js";
import type { InferSelectModel, InferInsertModel } from "drizzle-orm";

export const errorDetails = z.object({
	statusCode: z.number(),
	statusText: z.string(),
	responseText: z.string(),
	cause: z.string().optional(),
	/**
	 * What the API told the customer about a failed video job on a platform
	 * credential: this text, the rejection message or the neutral one. Read and
	 * removed by `toCustomerLog`.
	 */
	customerText: z.enum(["stored", "rejection", "neutral"]).optional(),
});

export const toolFunction = z.object({
	name: z.string(),
	description: z.string().optional(),
	parameters: z.record(z.string(), z.any()).optional(),
});

export const functionTool = z.object({
	type: z.literal("function"),
	function: toolFunction,
	// Recorded as sent: it is why the tool stayed out of the cached prompt
	// prefix on an Anthropic upstream.
	defer_loading: z.boolean().optional(),
});

export const toolSearchTool = z.object({
	type: z.literal("tool_search"),
	tool_search_type: z.string(),
	name: z.string().optional(),
});

export const webSearchTool = z.object({
	type: z.literal("web_search"),
	user_location: z
		.object({
			city: z.string().optional(),
			region: z.string().optional(),
			country: z.string().optional(),
			timezone: z.string().optional(),
		})
		.optional(),
	search_context_size: z.enum(["low", "medium", "high"]).optional(),
	max_uses: z.number().optional(),
});

export const webFetchTool = z.object({
	type: z.literal("web_fetch"),
	web_fetch_type: z.string(),
	name: z.string().optional(),
	max_uses: z.number().optional(),
});

export const tool = z.union([
	functionTool,
	webSearchTool,
	toolSearchTool,
	webFetchTool,
]);

export const toolChoice = z.union([
	z.literal("none"),
	z.literal("auto"),
	z.literal("required"),
	z.object({
		type: z.literal("function"),
		function: z.object({
			name: z.string(),
		}),
	}),
	// Recorded as sent: it is why a search-on-demand-only provider was routable
	// for this request, and why a web search was billed.
	z.object({
		type: z.literal("web_search"),
	}),
]);

export const toolCall = z.object({
	id: z.string(),
	type: z.literal("function"),
	function: z.object({
		name: z.string(),
		arguments: z.string(),
	}),
});

export const tools = z.array(tool);
export const toolResults = z.array(toolCall);

export type Log = InferSelectModel<typeof tables.log>;
type ApiKeyBase = InferSelectModel<typeof tables.apiKey>;
type ProjectBase = InferSelectModel<typeof tables.project>;
type OrganizationBase = InferSelectModel<typeof tables.organization>;
type UserBase = InferSelectModel<typeof tables.user>;
type ApiKeyIamRuleBase = InferSelectModel<typeof tables.apiKeyIamRule>;
type UserIamRuleBase = InferSelectModel<typeof tables.userIamRule>;

export type ApiKey = Omit<ApiKeyBase, "status" | "keyType" | "token"> & {
	status: "active" | "inactive" | "deleted" | null;
	keyType:
		"user" | "platform_secret" | "platform_publishable" | "end_user_customer";
};

export type EndCustomer = Omit<
	InferSelectModel<typeof tables.endCustomer>,
	"status"
> & {
	status: "active" | "blocked" | "deleted";
};

export type EndUserSession = Omit<
	InferSelectModel<typeof tables.endUserSession>,
	"status"
> & {
	status: "active" | "inactive" | "deleted";
};

export type Wallet = Omit<InferSelectModel<typeof tables.wallet>, "status"> & {
	status: "active" | "frozen";
};

export type WalletLedger = Omit<
	InferSelectModel<typeof tables.walletLedger>,
	"type"
> & {
	type:
		"topup" | "bonus" | "usage_debit" | "refund" | "adjustment" | "reversal";
};

export type WebhookEndpoint = Omit<
	InferSelectModel<typeof tables.webhookEndpoint>,
	"status"
> & {
	status: "active" | "disabled";
};

export type PlatformWebhookDelivery = Omit<
	InferSelectModel<typeof tables.platformWebhookDelivery>,
	"status"
> & {
	status: "pending" | "delivered" | "failed";
};

export type Project = Omit<ProjectBase, "status" | "mode"> & {
	mode: "api-keys" | "credits" | "hybrid";
	status: "active" | "inactive" | "deleted" | null;
};

export type Organization = Omit<
	OrganizationBase,
	"status" | "plan" | "retentionLevel" | "devPlan"
> & {
	plan: "free" | "pro" | "enterprise";
	retentionLevel: "retain" | "none";
	status: "active" | "inactive" | "deleted" | null;
	devPlan: "none" | "lite" | "pro" | "max";
};

export type User = UserBase;

export type ApiKeyIamRule = Omit<ApiKeyIamRuleBase, "status" | "ruleType"> & {
	ruleType: IamRuleType;
	status: "active" | "inactive";
};

export type UserIamRule = Omit<UserIamRuleBase, "status" | "ruleType"> & {
	ruleType: IamRuleType;
	status: "active" | "inactive";
};

export type LogInsertData = Omit<
	InferInsertModel<typeof tables.log>,
	"id" | "createdAt" | "updatedAt"
> & {
	id?: string;
};

/** A LOG_QUEUE message: the row plus queue metadata that is not a column. */
export type QueuedLogData = LogInsertData & {
	/** Epoch ms when the gateway published the row; absent on older publishers. */
	enqueuedAt?: number;
};

type SerializedOrganizationBase = Omit<
	Organization,
	| "createdAt"
	| "updatedAt"
	| "planExpiresAt"
	| "planStartedAt"
	| "stripeCustomerId"
	| "stripeSubscriptionId"
	| "subscriptionCancelled"
	| "trialStartDate"
	| "trialEndDate"
	| "paymentFailureCount"
	| "lastPaymentFailureAt"
	| "paymentFailureStartedAt"
	| "subscriptionPaymentStatus"
	// Admin-only trust-tier pin; the dashboard reads the resolved tier from
	// GET /orgs/{id}/limits instead.
	| "trustTierOverride"
	// Admin-only content filter pin and enforcement override.
	| "contentFilterTierOverride"
	| "contentFilterLogOnly"
	| "contentFilterExempt"
	// Admin-only provider/model access restriction.
	| "providerAccessRestriction"
	// Served by GET /orgs/{id}/compliance-alerts.
	| "complianceAlertSettings"
	// Served by GET /sso/auto-join-domain as the effective `trusted` state.
	| "ssoAutoJoinVerifiedDomain"
	| "devPlanBillingCycleStart"
	| "devPlanPremiumWeekStart"
	| "devPlanDayStart"
	| "devPlanStripeSubscriptionId"
	| "devPlanCancelled"
	| "devPlanExpiresAt"
	| "devPlanPendingTier"
	| "devPlanCardFingerprint"
	| "devPlanTierChangeClaimedAt"
	| "chatPlanBillingCycleStart"
	| "chatPlanStripeSubscriptionId"
	| "chatPlanCancelled"
	| "chatPlanExpiresAt"
	| "chatPlanCardFingerprint"
	| "lastTopUpAmount"
	// Served by GET /orgs/{id}/credit-alerts.
	| "creditAlertRecipients"
	// LLM SDK internals — not part of the dashboard-facing API surface.
	| "endUserMarginBalance"
	| "stripeConnectAccountId"
	| "stripeConnectOnboarded"
	// Only ever travels gateway -> provider; nothing in the dashboard needs it.
	| "safetyIdentifier"
	// Internal abuse-review state, surfaced in the admin dashboard only. The
	// enforcement messages on top-up and inference already explain the block.
	| "riskFlagged"
	// Admin-only referral minimum override; GET /orgs/{id}/referral-stats
	// reports the resulting eligibility.
	| "referralUnlocked"
	// Admin-only opt-in to the Blood gateway.
	| "bloodGatewayEnabled"
	// Trust & safety state, admin dashboard only.
	| "legalHoldUntil"
	// GET /orgs returns the effective list instead.
	| "enterpriseFeatures"
> & {
	createdAt: string;
	updatedAt: string;
	planExpiresAt: string | null;
	planStartedAt: string | null;
	trialStartDate: string | null;
	trialEndDate: string | null;
	devPlanBillingCycleStart: string | null;
	devPlanPremiumWeekStart: string | null;
	devPlanDayStart: string | null;
	devPlanExpiresAt: string | null;
	chatPlanBillingCycleStart: string | null;
	chatPlanExpiresAt: string | null;
};

// Omitted from organization responses for non-admin members.
export const organizationBillingFields = {
	billingEmail: true,
	billingCompany: true,
	billingAddress: true,
	billingTaxId: true,
	billingNotes: true,
	credits: true,
	autoTopUpEnabled: true,
	autoTopUpThreshold: true,
	autoTopUpAmount: true,
	referralEarnings: true,
	referralBonusEnabled: true,
	referralBonusPercent: true,
	devPlanCycle: true,
	devPlanCreditsUsed: true,
	devPlanCreditsLimit: true,
	devPlanPremiumCreditsUsed: true,
	devPlanPremiumWeekStart: true,
	devPlanDailyCreditsUsed: true,
	devPlanDayStart: true,
	devPlanResetPassesLite: true,
	devPlanResetPassesPro: true,
	devPlanResetPassesMax: true,
	devPlanIncludedResetPassesUsed: true,
	devPlanBillingCycleStart: true,
	devPlanPaygEnabled: true,
	devPlanBillingOverride: true,
	chatPlanCycle: true,
	chatPlanCreditsUsed: true,
	chatPlanCreditsLimit: true,
	chatPlanBillingCycleStart: true,
} as const;

export type SerializedOrganization = Omit<
	SerializedOrganizationBase,
	keyof typeof organizationBillingFields
> &
	Partial<
		Pick<SerializedOrganizationBase, keyof typeof organizationBillingFields>
	>;

// `sharedSessions` is read and written through its own endpoints, so the
// project responses do not declare it.
export type SerializedProject = Omit<
	Project,
	"createdAt" | "updatedAt" | "sharedSessions"
> & {
	createdAt: string;
	updatedAt: string;
};

export type SerializedUser = Pick<User, "id" | "email" | "name">;

export type SerializedApiKey = Omit<
	ApiKey,
	| "createdAt"
	| "updatedAt"
	| "currentPeriodStartedAt"
	| "expiresAt"
	| "tokenHash"
	| "tokenMasked"
	// LLM SDK internals — hidden aggregate keys aren't surfaced here.
	| "keyType"
	| "endCustomerWalletId"
	// Only ever travels gateway -> provider; surfaced in the admin dashboard.
	| "safetyIdentifier"
> & {
	createdAt: string;
	updatedAt: string;
	currentPeriodStartedAt: string | null;
	expiresAt: string | null;
};

export type SerializedApiKeyIamRule = Omit<
	ApiKeyIamRule,
	"createdAt" | "updatedAt"
> & {
	createdAt: string;
	updatedAt: string;
};

export type SerializedUserIamRule = Omit<
	UserIamRule,
	"createdAt" | "updatedAt"
> & {
	createdAt: string;
	updatedAt: string;
};
