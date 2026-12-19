import { organizationBillingFields } from "@llmgateway/db";
import { accountBlockMessage } from "@llmgateway/shared/account-block";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";
import { isOrganizationAdmin } from "@llmgateway/shared/organization-roles";

import type { Organization, SerializedOrganization } from "@llmgateway/db";

export function serializeOrganization(
	organization: Organization,
	role: string | undefined,
): SerializedOrganization {
	const serialized: SerializedOrganization = {
		id: organization.id,
		createdAt: organization.createdAt.toISOString(),
		updatedAt: organization.updatedAt.toISOString(),
		name: organization.name,
		logo: organization.logo,
		billingEmail: organization.billingEmail,
		billingCompany: organization.billingCompany,
		billingAddress: organization.billingAddress,
		billingTaxId: organization.billingTaxId,
		billingNotes: organization.billingNotes,
		credits: organization.credits,
		plan: organization.plan,
		planExpiresAt: organization.planExpiresAt?.toISOString() ?? null,
		planStartedAt: organization.planStartedAt?.toISOString() ?? null,
		isTrialActive: organization.isTrialActive,
		trialStartDate: organization.trialStartDate?.toISOString() ?? null,
		trialEndDate: organization.trialEndDate?.toISOString() ?? null,
		seats: organization.seats,
		apiKeyLimit: organization.apiKeyLimit,
		projectLimit: organization.projectLimit,
		retentionLevel: organization.retentionLevel,
		providerCompliancePolicy: organization.providerCompliancePolicy,
		smartRoutingConfig: organization.smartRoutingConfig,
		ssoAutoJoinDomain: organization.ssoAutoJoinDomain,
		webSearchEngine: organization.webSearchEngine,
		status: organization.status,
		// The child-safety reason code is internal; customers see a neutral notice.
		blockReason:
			organization.blockReason === CHILD_SAFETY_REVIEW_BLOCK_REASON
				? accountBlockMessage(organization.blockReason)
				: organization.blockReason,
		autoTopUpEnabled: organization.autoTopUpEnabled,
		autoTopUpThreshold: organization.autoTopUpThreshold,
		autoTopUpAmount: organization.autoTopUpAmount,
		referralEarnings: organization.referralEarnings,
		referralBonusEnabled: organization.referralBonusEnabled,
		referralBonusPercent: organization.referralBonusPercent,
		dataStreamsEnabled: organization.dataStreamsEnabled,
		requestLogExportEnabled: organization.requestLogExportEnabled,
		kind: organization.kind,
		devPlan: organization.devPlan,
		devPlanCycle: organization.devPlanCycle,
		devPlanCreditsUsed: organization.devPlanCreditsUsed,
		devPlanCreditsLimit: organization.devPlanCreditsLimit,
		devPlanPremiumCreditsUsed: organization.devPlanPremiumCreditsUsed,
		devPlanPremiumWeekStart:
			organization.devPlanPremiumWeekStart?.toISOString() ?? null,
		devPlanDailyCreditsUsed: organization.devPlanDailyCreditsUsed,
		devPlanDayStart: organization.devPlanDayStart?.toISOString() ?? null,
		devPlanResetPassesLite: organization.devPlanResetPassesLite,
		devPlanResetPassesPro: organization.devPlanResetPassesPro,
		devPlanResetPassesMax: organization.devPlanResetPassesMax,
		devPlanIncludedResetPassesUsed: organization.devPlanIncludedResetPassesUsed,
		devPlanBillingCycleStart:
			organization.devPlanBillingCycleStart?.toISOString() ?? null,
		devPlanExpiresAt: organization.devPlanExpiresAt?.toISOString() ?? null,
		devPlanServiceTier: organization.devPlanServiceTier,
		devPlanPaygEnabled: organization.devPlanPaygEnabled,
		devPlanBillingOverride: organization.devPlanBillingOverride,
		chatPlan: organization.chatPlan,
		chatPlanCycle: organization.chatPlanCycle,
		chatPlanCreditsUsed: organization.chatPlanCreditsUsed,
		chatPlanCreditsLimit: organization.chatPlanCreditsLimit,
		chatPlanBillingCycleStart:
			organization.chatPlanBillingCycleStart?.toISOString() ?? null,
		chatPlanExpiresAt: organization.chatPlanExpiresAt?.toISOString() ?? null,
		defaultDeveloperMaxApiKeys: organization.defaultDeveloperMaxApiKeys,
		defaultDeveloperUsageLimit: organization.defaultDeveloperUsageLimit,
		defaultDeveloperPeriodUsageLimit:
			organization.defaultDeveloperPeriodUsageLimit,
		defaultDeveloperPeriodUsageDurationValue:
			organization.defaultDeveloperPeriodUsageDurationValue,
		defaultDeveloperPeriodUsageDurationUnit:
			organization.defaultDeveloperPeriodUsageDurationUnit,
		maxApiKeyLifetimeDays: organization.maxApiKeyLifetimeDays,
	};

	if (isOrganizationAdmin(role)) {
		return serialized;
	}
	return Object.fromEntries(
		Object.entries(serialized).filter(
			([field]) => !Object.hasOwn(organizationBillingFields, field),
		),
	) as SerializedOrganization;
}
