import type {
	SerializedOrganization,
	SerializedProject,
	SerializedUser,
	SerializedApiKey,
	SerializedApiKeyIamRule,
} from "@llmgateway/db";
import type { ApiKeyLimitConstraints } from "@llmgateway/shared";
import type { EnterpriseFeature } from "@llmgateway/shared/enterprise-features";

// `role` is the authenticated user's role in the org, populated by GET /orgs so
// the dashboard can gate org-level UI for project-scoped "developer" members.
export type Organization = SerializedOrganization & {
	role?: "owner" | "admin" | "project_admin" | "developer";
	enterpriseAccess?: boolean;
	// Effective enterprise features; see `hasEnterpriseFeature`.
	enterpriseFeatures?: EnterpriseFeature[];
};
export type Project = SerializedProject;
export type User = SerializedUser | null;

export type ApiKey = Omit<SerializedApiKey, "token"> & {
	currentPeriodResetAt: string | null;
	maskedToken: string;
	iamRules?: Omit<SerializedApiKeyIamRule, "apiKeyId">[];
	creator?: { id: string; name: string | null; email: string } | null;
	// Effective member budget of the key's creator, returned by GET /keys/api so
	// the limits editor validates against the cap that actually applies.
	ownerBudget?: ApiKeyLimitConstraints | null;
	// Spend and requests inside the selected usage period; null for all time.
	periodUsage?: string | null;
	periodRequestCount?: number | null;
	// Start of the latest hour in which the key served a request.
	lastUsedAt?: string | null;
	// Expires later than the organization's maximum key lifetime allows, or never.
	exceedsMaxLifetime?: boolean;
};
