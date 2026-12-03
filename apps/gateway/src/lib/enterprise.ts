import {
	getOrganizationEnvVariant,
	type ModelDefinition,
} from "@llmgateway/models";
import {
	effectivePlanWithoutEnterpriseAccess,
	hasOrganizationEnterpriseAccess,
	hasOrganizationEnterpriseFeature,
	type EnterpriseFeatureOrganization,
} from "@llmgateway/shared/enterprise-license";

type OrganizationForVariant =
	| (Exclude<Parameters<typeof getOrganizationEnvVariant>[0], undefined> & {
			id: string;
	  })
	| undefined;

export { hasOrganizationEnterpriseAccess, hasOrganizationEnterpriseFeature };

export function getLicensedOrganizationEnvVariant(
	organization: OrganizationForVariant,
): ReturnType<typeof getOrganizationEnvVariant> {
	if (!organization) {
		return undefined;
	}

	return getOrganizationEnvVariant({
		...organization,
		plan: effectivePlanWithoutEnterpriseAccess(
			organization.id,
			organization.plan as "free" | "pro" | "enterprise",
		),
	});
}

export function getLicensedOrganizationPlan(
	organizationId: string | null | undefined,
	plan: "free" | "pro" | "enterprise" | null | undefined,
): "free" | "pro" | "enterprise" {
	return effectivePlanWithoutEnterpriseAccess(organizationId, plan);
}

/**
 * Whether the organization may use a model. `enterpriseOnly` models require
 * the `enterprise_models` feature, which is only granted after KYC.
 */
export function canUseModel(
	model: Pick<ModelDefinition, "enterpriseOnly">,
	organization: EnterpriseFeatureOrganization | null | undefined,
): boolean {
	return (
		!model.enterpriseOnly ||
		hasOrganizationEnterpriseFeature(organization, "enterprise_models")
	);
}

export function enterpriseOnlyModelMessage(modelId: string): string {
	return `Model ${modelId} is only available on the enterprise plan. Contact us at contact@llmgateway.io to upgrade to enterprise.`;
}
