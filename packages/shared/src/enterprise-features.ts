// Enterprise feature groups an admin grants per organization. Browser-safe:
// enforcement lives in `enterprise-license.ts`.
export const ENTERPRISE_FEATURES = [
	"sso",
	"access_control",
	"audit_logs",
	"analytics",
	"guardrails",
	"compliance",
	"data_retention",
	"data_streams",
	"master_keys",
	"custom_providers",
	"advanced_routing",
	"skills",
	"shared_sessions",
	"enterprise_models",
] as const;

export type EnterpriseFeature = (typeof ENTERPRISE_FEATURES)[number];

export const ENTERPRISE_FEATURE_DETAILS: Readonly<
	Record<EnterpriseFeature, { label: string; description: string }>
> = {
	sso: {
		label: "SSO & SCIM",
		description:
			"SAML/OIDC single sign-on, SCIM provisioning, domain auto-join",
	},
	access_control: {
		label: "Teams & access control",
		description: "Teams, project-scoped roles and IP allow-lists",
	},
	audit_logs: {
		label: "Audit logs",
		description: "Audit log of organization actions",
	},
	analytics: {
		label: "Advanced analytics",
		description: "Organization analytics and extended date ranges",
	},
	guardrails: {
		label: "Guardrails",
		description: "Content guardrails and security events",
	},
	compliance: {
		label: "Provider compliance",
		description: "Provider compliance policies and alerts",
	},
	data_retention: {
		label: "Data retention",
		description: "Retain full request and response payloads",
	},
	data_streams: {
		label: "Data streams",
		description: "Stream request logs to your own storage",
	},
	master_keys: {
		label: "Master keys",
		description: "Organization-wide keys for programmatic management",
	},
	custom_providers: {
		label: "Custom providers",
		description: "Custom providers, base URLs and custom models",
	},
	advanced_routing: {
		label: "Advanced routing",
		description: "Routing configs and dynamic routes",
	},
	skills: {
		label: "Organization skills",
		description: "Shared skills for coding agents",
	},
	shared_sessions: {
		label: "Shared sessions",
		description: "Coding agents continue each other's sessions",
	},
	enterprise_models: {
		label: "Enterprise models",
		description: "Access to enterprise-only models",
	},
};

export function isEnterpriseFeature(value: string): value is EnterpriseFeature {
	return (ENTERPRISE_FEATURES as readonly string[]).includes(value);
}

/** Known keys from `values`, deduplicated, in canonical order. */
export function normalizeEnterpriseFeatures(
	values: readonly string[] | null | undefined,
): EnterpriseFeature[] {
	if (!values) {
		return [];
	}
	return ENTERPRISE_FEATURES.filter((feature) => values.includes(feature));
}

/**
 * Features granted by licences and organizations from before feature keys
 * existed. Frozen: a key added to ENTERPRISE_FEATURES later must not be added
 * here, so those grants never widen on their own.
 */
export const LEGACY_ENTERPRISE_FEATURES: readonly EnterpriseFeature[] = [
	"sso",
	"access_control",
	"audit_logs",
	"analytics",
	"guardrails",
	"compliance",
	"data_retention",
	"data_streams",
	"master_keys",
	"custom_providers",
	"advanced_routing",
	"skills",
	"enterprise_models",
];
