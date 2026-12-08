import type { Organization } from "@/lib/types";
import type { EnterpriseFeature } from "@llmgateway/shared/enterprise-features";

/**
 * Whether the org may use an enterprise feature. Falls back to
 * `enterpriseAccess` when the API does not return `enterpriseFeatures` yet.
 * UX only; the API enforces the same check.
 */
export function hasEnterpriseFeature(
	organization:
		| Pick<Organization, "enterpriseAccess" | "enterpriseFeatures">
		| null
		| undefined,
	feature: EnterpriseFeature,
): boolean {
	if (!organization) {
		return false;
	}
	if (organization.enterpriseFeatures === undefined) {
		return organization.enterpriseAccess === true;
	}
	return organization.enterpriseFeatures.includes(feature);
}
