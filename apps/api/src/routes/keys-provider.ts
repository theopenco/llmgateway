import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { validateAirsideKey } from "@/lib/airside-provider-key.js";
import { assertOrganizationProviderKey } from "@/lib/organization-provider-key.js";
import {
	allowedModelsSchema,
	normalizeAllowedModels,
	pickAllowedValidationModel,
	validateAllowedModels,
} from "@/lib/provider-key-allowed-models.js";
import {
	modelRateLimitModelIds,
	normalizeModelRateLimits,
	pickProviderKeyRateLimits,
	providerKeyRateLimitChanges,
	providerKeyRateLimitsInputShape,
	providerKeyRateLimitsOutputShape,
	providerKeyRateLimitUpdates,
} from "@/lib/provider-key-rate-limits.js";
import { createNullableLimitSchema } from "@/routes/keys-api.js";
import {
	getActiveUserOrganizationIds,
	getAdminOrganizationIds,
} from "@/utils/authorization.js";
import { createRoute } from "@/utils/create-route.js";

import {
	encryptProviderKeyForStorage,
	encryptVaultReferenceForStorage,
	isVaultProviderKey,
	ProviderVaultError,
	resolveProviderKey,
	resolveVaultReference,
	VAULT_REFERENCE_PATTERN,
	readProviderKeyMask,
	redactToken,
	resolveVertexApiKeyProject,
	validateProviderKey,
} from "@llmgateway/actions";
import { logAuditEvent } from "@llmgateway/audit";
import {
	getEffectiveProviders,
	and,
	cdb,
	db,
	eq,
	deletedProviderKeyStatus,
	inArray,
	isRemovedProviderKeyStatus,
	notInArray,
	REMOVED_PROVIDER_KEY_STATUSES,
	shortid,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	isStealthProvider,
	providers,
	regionEndpointRequiresWorkspaceId,
} from "@llmgateway/models";
import {
	CUSTOM_PROVIDER_NAME_MESSAGE,
	CUSTOM_PROVIDER_NAME_REGEX,
	isProviderBaseUrlOverrideAllowed,
	PROVIDER_BASE_URL_OVERRIDE_DISABLED_MESSAGE,
	RESERVED_CUSTOM_PROVIDER_NAME_MESSAGE,
	RESERVED_CUSTOM_PROVIDER_NAMES,
	PROVIDER_HOSTNAME_LABEL_REGEX,
	CLOUDFLARE_ACCOUNT_ID_MESSAGE,
	CLOUDFLARE_ACCOUNT_ID_REGEX,
} from "@llmgateway/shared";
import {
	hasOrganizationEnterpriseFeature,
	type EnterpriseFeatureOrganization,
} from "@llmgateway/shared/enterprise-license";
import {
	assertSafeProviderUrl,
	isTransientHostResolutionError,
} from "@llmgateway/shared/url-safety-node";

import type { ServerTypes } from "@/vars.js";
import type {
	ProviderKeyComplianceAttestation,
	ProviderKeyModelRateLimits,
	ProviderKeyOptions,
} from "@llmgateway/db";
import type { ProviderId } from "@llmgateway/models";

export const keysProvider = new OpenAPIHono<ServerTypes>();

// Self-attested compliance posture for a custom provider key. Client-supplied
// fields only — attestedAt/attestedByUserId are stamped server-side.
export const complianceAttestationSchema = z.object({
	soc2: z
		.union([z.literal(1), z.literal(2)])
		.nullable()
		.optional()
		.openapi({ type: "integer", enum: [1, 2, null] }),
	iso27001: z.boolean().nullable().optional(),
	gdpr: z.boolean().nullable().optional(),
	apiTraining: z.boolean().nullable().optional(),
	promptLogging: z.boolean().nullable().optional(),
	retentionPeriod: z.string().max(64).nullable().optional(),
	headquarters: z
		.string()
		.regex(/^[A-Z]{2}$/, "Must be an ISO 3166-1 alpha-2 country code")
		.nullable()
		.optional(),
});

// Mirrors ProviderKeyOptions.aws_bedrock_region in packages/db.
const awsBedrockRegionSchema = z.enum([
	"global",
	"us",
	"eu",
	"apac",
	"au",
	"jp",
	"us-east-1",
	"us-east-2",
	"us-west-2",
	"eu-central-1",
	"eu-north-1",
	"eu-west-1",
	"eu-west-2",
	"eu-west-3",
	"ap-northeast-1",
	"ap-northeast-2",
	"ap-southeast-1",
	"ap-southeast-2",
]);

// In-region Mantle deployments a BYOK key can be pinned to.
const awsMantleRegionSchema = z.enum([
	"us-east-1",
	"us-east-2",
	"us-west-2",
	"eu-north-1",
	"eu-central-1",
	"eu-west-1",
	"eu-west-2",
	"ap-northeast-1",
]);

// A region id from the provider's catalogue `regionConfig`.
function providerRegionSchema(providerId: ProviderId) {
	const regionIds =
		providers
			.find((provider) => provider.id === providerId)
			?.regionConfig?.regions.map((region) => region.id) ?? [];
	return z.string().refine((value) => regionIds.includes(value), {
		message: `Must be one of: ${regionIds.join(", ")}`,
	});
}

// Create a schema for provider key responses
// Using z.object directly instead of createSelectSchema due to compatibility issues
export const providerKeySchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	token: z.string(),
	provider: z.string(),
	name: z.string().nullable(),
	description: z.string().nullable(),
	baseUrl: z.string().nullable(),
	options: z
		.object({
			aws_bedrock_region_prefix: z
				.enum(["us.", "global.", "eu.", "apac."])
				.optional(),
			aws_bedrock_region: awsBedrockRegionSchema.optional(),
			azure_resource: z.string().optional(),
			azure_api_version: z.string().optional(),
			azure_deployment_type: z.enum(["openai", "ai-foundry"]).optional(),
			azure_validation_model: z.string().optional(),
			azure_deployment_name: z.string().optional(),
			azure_anthropic_resource: z.string().optional(),
			alibaba_region: z
				.enum([
					"singapore",
					"eu-frankfurt",
					"us-virginia",
					"cn-beijing",
					"cn-hongkong",
					"ap-tokyo",
				])
				.optional(),
			alibaba_workspace_id: z.string().optional(),
			aws_mantle_region: awsMantleRegionSchema.optional(),
			google_vertex_region: z.string().optional(),
			vertex_anthropic_region: z.string().optional(),
			vertex_openai_project_id: z.string().optional(),
			cloudflare_account_id: z.string().optional(),
		})
		.nullable(),
	status: z.enum(["active", "inactive", "deleted"]).nullable(),
	customModelsOnly: z.boolean(),
	forwardCacheControl: z.boolean(),
	complianceAttestation: complianceAttestationSchema
		.extend({
			attestedAt: z.string().optional(),
			attestedByUserId: z.string().optional(),
		})
		.nullable(),
	organizationId: z.string(),
});

// Public response shape for provider key endpoints. Listed explicitly
// (not via .omit) so that any future secret-bearing column added to
// the provider_key table does not leak by default. Shared with the
// master-key custom-provider API, which serves the same rows.
export const providerKeyPublicSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	provider: z.string(),
	name: z.string().nullable(),
	description: z.string().nullable(),
	baseUrl: z.string().nullable(),
	options: providerKeySchema.shape.options,
	status: providerKeySchema.shape.status,
	customModelsOnly: providerKeySchema.shape.customModelsOnly,
	forwardCacheControl: providerKeySchema.shape.forwardCacheControl,
	complianceAttestation: providerKeySchema.shape.complianceAttestation,
	organizationId: z.string(),
	/** USD spend cap; the key auto-deactivates when usage reaches it. */
	usageLimit: z.string().nullable(),
	/** Cumulative upstream spend (USD) attributed by the billing worker. */
	usage: z.string(),
	maskedToken: z.string(),
	credentialSource: z.enum(["inline", "vault"]),
	/**
	 * Canonical model ids this key may serve; routing skips it for any other
	 * model and (in hybrid mode) falls back to credits instead. Null means the
	 * key serves the provider's full catalogue.
	 */
	allowedModels: z.array(z.string()).nullable(),
	/** Request and token caps for this key; it leaves rotation while at one. */
	...providerKeyRateLimitsOutputShape,
});

type ProviderKeyRow = typeof tables.providerKey.$inferSelect;

// A key in its teardown grace period is deleted as far as its owner is
// concerned.
function publicProviderKeyStatus(status: ProviderKeyRow["status"]) {
	return status === "pending_deletion" ? "deleted" : status;
}

// Every row served by these routes is organization-owned: they all query by
// organizationId. Platform-managed credentials (organizationId NULL) are
// administered from the admin dashboard and never surface here.
export function toPublicProviderKey(row: ProviderKeyRow) {
	assertOrganizationProviderKey(row);
	return {
		id: row.id,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		provider: row.provider,
		name: row.name,
		description: row.description,
		baseUrl: row.baseUrl,
		options: row.options,
		status: publicProviderKeyStatus(row.status),
		customModelsOnly: row.customModelsOnly,
		forwardCacheControl: row.forwardCacheControl,
		// The organization's own compliance attestation for its custom provider,
		// shown back in the dashboard. Not secret-bearing.
		complianceAttestation: row.complianceAttestation,
		organizationId: row.organizationId,
		usageLimit: row.usageLimit,
		usage: row.usage,
		maskedToken: readProviderKeyMask(row),
		credentialSource: isVaultProviderKey(row)
			? ("vault" as const)
			: ("inline" as const),
		allowedModels: row.allowedModels,
		...pickProviderKeyRateLimits(row),
	};
}

/**
 * Per-model caps need canonical model ids the provider serves, so custom
 * provider keys (whose models are org-defined) cannot carry them.
 */
async function validateModelRateLimits(
	provider: string,
	limits: ProviderKeyModelRateLimits | null,
	options: ProviderKeyOptions | undefined,
	stored?: ProviderKeyModelRateLimits | null,
): Promise<void> {
	const modelIds = modelRateLimitModelIds(limits, stored);
	if (!modelIds) {
		return;
	}
	if (provider === "custom") {
		throw new HTTPException(400, {
			message: "modelRateLimits cannot be set on custom provider keys.",
		});
	}
	await validateAllowedModels(provider, modelIds, options);
}

/**
 * A custom provider serves models that exist only in the organization's own
 * catalogue, so there is nothing for a canonical-model-id restriction to match
 * against. Restricting which of a custom provider's models are served is what
 * `customModelsOnly` plus the org's model list already does.
 */
function assertAllowedModelsSupported(provider: string) {
	if (provider === "custom") {
		throw new HTTPException(400, {
			message:
				"allowedModels cannot be set on custom provider keys. Manage a custom provider's models from its model list instead.",
		});
	}
}

/**
 * Custom providers and base URL overrides on built-in providers point upstream
 * traffic at a host the organization controls, so creating or editing them is
 * an enterprise feature. Existing keys on other plans keep serving and can
 * still be toggled or deleted.
 */
function assertEnterpriseFeature(
	organization: EnterpriseFeatureOrganization | null | undefined,
	feature: string,
) {
	if (!hasOrganizationEnterpriseFeature(organization, "custom_providers")) {
		throw new HTTPException(403, {
			message: `${feature} are not included in your enterprise plan`,
		});
	}
}

function assertCustomProviderEnterprise(
	organization: EnterpriseFeatureOrganization | null | undefined,
) {
	assertEnterpriseFeature(organization, "Custom providers");
}

// The custom provider name is the routing prefix used in `<name>/<model>`
// model strings, so it must stay URL-safe and unique within the organization.
export const customProviderNameSchema = z
	.string()
	.regex(CUSTOM_PROVIDER_NAME_REGEX, CUSTOM_PROVIDER_NAME_MESSAGE)
	.refine(
		(name) =>
			!(RESERVED_CUSTOM_PROVIDER_NAMES as readonly string[]).includes(name),
		RESERVED_CUSTOM_PROVIDER_NAME_MESSAGE,
	)
	// Catalogue provider ids (e.g. "openai", "custom") always win the
	// `<name>/<model>` prefix in parseModelInput, so a colliding custom
	// provider would be unaddressable.
	.refine(
		(name) => !providers.some((provider) => provider.id === name),
		"This name matches a built-in provider id and cannot be used as a custom provider name",
	);

export async function assertCustomProviderNameAvailable(
	organizationId: string,
	name: string,
) {
	const existing = await db.query.providerKey.findFirst({
		where: {
			status: { ne: "deleted" },
			provider: { eq: "custom" },
			name: { eq: name },
			organizationId: { eq: organizationId },
		},
	});

	if (existing) {
		throw new HTTPException(400, {
			message: `A custom provider named '${name}' already exists for this organization`,
		});
	}

	// Custom provider names share the "name/model" request-prefix namespace
	// with Airside carrier ids. A collision would make the gateway resolve the
	// carrier before this organization's key, so the namespaces stay disjoint
	// (carrier registration enforces the mirror check).
	const carrier = await db.query.providerClaim.findFirst({
		where: {
			providerId: { eq: name },
			status: { in: ["pending", "active"] },
		},
		columns: { id: true },
	});
	if (carrier) {
		throw new HTTPException(400, {
			message: `'${name}' is a registered carrier on LLM Gateway — pick a different custom provider name`,
		});
	}
}

/**
 * SSRF guard: reject base URLs that resolve to internal/reserved addresses
 * before they are stored or used as an outbound fetch target. No-op unless the
 * hosted provider URL guard is enabled.
 */
export async function assertProviderBaseUrlAllowed(baseUrl: string) {
	try {
		await assertSafeProviderUrl(baseUrl);
	} catch (error) {
		// A resolver outage is ours to retry, not the caller's input to fix:
		// surface it as 503 so it is logged server-side and the client retries.
		const status = isTransientHostResolutionError(error) ? 503 : 400;
		throw new HTTPException(status, {
			message:
				error instanceof Error
					? error.message
					: "Provider base URL is not allowed",
		});
	}
}

/**
 * Provenance is stamped server-side only so the audit trail can't be forged by
 * the request body.
 */
export function stampComplianceAttestation(
	attestation: z.infer<typeof complianceAttestationSchema> | null,
	userId: string,
): ProviderKeyComplianceAttestation | null {
	return attestation
		? {
				...attestation,
				attestedAt: new Date().toISOString(),
				attestedByUserId: userId,
			}
		: null;
}

// Schema for creating a new provider key
// Regular API keys must be printable ASCII without whitespace, but
// service-account keys (Vertex providers) are JSON blobs that may be
// pretty-printed, so ASCII whitespace is allowed when the value parses as a
// JSON object.
export function isValidProviderToken(value: string): boolean {
	if (/^[\x21-\x7E]+$/.test(value)) {
		return true;
	}
	if (!/^[\t\n\r\x20-\x7E]+$/.test(value)) {
		return false;
	}
	const trimmed = value.trim();
	if (!trimmed.startsWith("{")) {
		return false;
	}
	try {
		JSON.parse(trimmed);
		return true;
	} catch {
		return false;
	}
}

// Every option below ends up inside the URL the gateway calls, so each is
// restricted to the shape the provider itself issues. A resource or workspace
// id becomes a hostname label — `evil.example.com/` would otherwise smuggle a
// different host into the endpoint — while a deployment name, model or api
// version lands in the path or query and must not be able to reshape it.
const WORKSPACE_ID_MESSAGE =
	"Workspace ID must be 1-64 characters of letters, digits, or hyphens";
const AZURE_RESOURCE_MESSAGE =
	"Azure resource must be 1-64 characters of letters, digits, or hyphens";
const AZURE_PATH_SEGMENT_MESSAGE =
	"Must be 1-128 characters of letters, digits, dots, underscores, or hyphens";
const GCP_PROJECT_ID_MESSAGE =
	"Project ID must be 6-30 characters: a lowercase letter, then lowercase letters, digits or hyphens";
const azureResourceSchema = z
	.string()
	.regex(PROVIDER_HOSTNAME_LABEL_REGEX, AZURE_RESOURCE_MESSAGE);
const azurePathSegmentSchema = z
	.string()
	.regex(/^[A-Za-z0-9._-]{1,128}$/, AZURE_PATH_SEGMENT_MESSAGE);
const gcpProjectIdSchema = z
	.string()
	.regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, GCP_PROJECT_ID_MESSAGE);
const workspaceIdSchema = z
	.string()
	.regex(PROVIDER_HOSTNAME_LABEL_REGEX, WORKSPACE_ID_MESSAGE);
const cloudflareAccountIdSchema = z
	.string()
	.regex(CLOUDFLARE_ACCOUNT_ID_REGEX, CLOUDFLARE_ACCOUNT_ID_MESSAGE);

/**
 * Stored options the gateway interpolates into the upstream hostname and
 * rejects at request time when malformed. Re-enabling a key checks only these:
 * other options on older keys may predate the create schema yet still work
 * (e.g. a Vertex project number detected at creation).
 */
const endpointHostOptionsSchema = z.object({
	azure_resource: azureResourceSchema.nullish(),
	azure_anthropic_resource: azureResourceSchema.nullish(),
	alibaba_workspace_id: workspaceIdSchema.nullish(),
	cloudflare_account_id: cloudflareAccountIdSchema.nullish(),
});

/**
 * A workspace id is optional: a region whose endpoint is workspace-scoped
 * still reaches a shared entry point without one. It is only mandatory for a
 * region that has no such fallback, which is enforced here so a direct API
 * client cannot store a key whose endpoint can never be built.
 */
function validateWorkspaceScopedRegion(
	options: { alibaba_region?: string; alibaba_workspace_id?: string },
	ctx: z.RefinementCtx,
) {
	const region = options.alibaba_region;
	if (!region || !regionEndpointRequiresWorkspaceId("alibaba", region)) {
		return;
	}
	if (!options.alibaba_workspace_id) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			path: ["alibaba_workspace_id"],
			message: `The ${region} region has no shared endpoint, so a workspace ID is required.`,
		});
	}
}

function rejectUnavailableVault(error: unknown): never {
	if (error instanceof ProviderVaultError) {
		throw new HTTPException(400, { message: error.message });
	}
	throw error;
}

const createProviderKeySchema = z
	.object({
		provider: z.string().min(1).max(100),
		token: z
			.string()
			.min(1, "API key is required")
			.refine(isValidProviderToken, {
				message:
					"API key contains invalid characters. Make sure you copied the actual key, not a masked version.",
			})
			.optional(),
		vaultRef: z.string().regex(VAULT_REFERENCE_PATTERN).optional(),
		name: customProviderNameSchema.optional(),
		description: z.string().trim().max(200).optional(),
		baseUrl: z.string().url().optional(),
		options: z
			.object({
				aws_bedrock_region_prefix: z
					.enum(["us.", "global.", "eu.", "apac."])
					.optional(),
				aws_bedrock_region: awsBedrockRegionSchema.optional(),
				azure_resource: azureResourceSchema.optional(),
				azure_api_version: azurePathSegmentSchema.optional(),
				azure_deployment_type: z.enum(["openai", "ai-foundry"]).optional(),
				azure_validation_model: azurePathSegmentSchema.optional(),
				azure_deployment_name: azurePathSegmentSchema.optional(),
				azure_anthropic_resource: azureResourceSchema.optional(),
				alibaba_region: z
					.enum([
						"singapore",
						"eu-frankfurt",
						"us-virginia",
						"cn-beijing",
						"cn-hongkong",
						"ap-tokyo",
					])
					.optional(),
				alibaba_workspace_id: workspaceIdSchema.optional(),
				aws_mantle_region: awsMantleRegionSchema.optional(),
				google_vertex_project_id: gcpProjectIdSchema.optional(),
				google_vertex_region: providerRegionSchema("google-vertex").optional(),
				vertex_anthropic_region:
					providerRegionSchema("vertex-anthropic").optional(),
				vertex_openai_project_id: gcpProjectIdSchema.optional(),
				cloudflare_account_id: cloudflareAccountIdSchema.optional(),
			})
			.superRefine(validateWorkspaceScopedRegion)
			.optional(),
		organizationId: z.string().min(1, "Organization ID is required"),
		// Optional USD spend cap; the key auto-deactivates when its cumulative
		// attributed spend reaches it.
		usageLimit: createNullableLimitSchema("Usage limit").optional(),
		// Optional allowlist of canonical model ids this key may serve. Empty/null
		// means the provider's full catalogue.
		allowedModels: allowedModelsSchema,
		// Custom providers only: forward caller `cache_control` markers upstream.
		forwardCacheControl: z.boolean().optional(),
		...providerKeyRateLimitsInputShape,
	})
	.refine(
		({ token, vaultRef }) => (token === undefined) !== (vaultRef === undefined),
		{
			message: "Provide exactly one of token or vaultRef.",
		},
	);

// Schema for updating a provider key status / settings
const updateProviderKeyStatusSchema = z
	.object({
		status: z.enum(["active", "inactive"]).optional(),
		// Canonical model ids this key may serve; `null` (or an empty list)
		// removes the restriction.
		allowedModels: allowedModelsSchema,
		// Custom providers only: renames the provider, which changes the model
		// prefix used in requests (e.g. "myprovider/some-model").
		name: customProviderNameSchema.optional(),
		// Organization-owned display label. Empty input clears it.
		description: z.string().trim().max(200).nullable().optional(),
		// Custom providers only: restrict requests to catalog-defined models.
		customModelsOnly: z.boolean().optional(),
		// Custom providers only: forward caller `cache_control` markers upstream
		// instead of stripping them.
		forwardCacheControl: z.boolean().optional(),
		// Custom providers only: self-attested compliance posture. `null` clears
		// the attestation (restoring the fail-closed blocked state).
		complianceAttestation: complianceAttestationSchema.nullable().optional(),
		// USD spend cap; `null` clears it.
		usageLimit: createNullableLimitSchema("Usage limit").optional(),
		...providerKeyRateLimitsInputShape,
	})
	.refine(
		(v) =>
			Object.keys(providerKeyRateLimitUpdates(v)).length > 0 ||
			v.status !== undefined ||
			v.name !== undefined ||
			v.description !== undefined ||
			v.customModelsOnly !== undefined ||
			v.forwardCacheControl !== undefined ||
			v.complianceAttestation !== undefined ||
			v.usageLimit !== undefined ||
			v.allowedModels !== undefined,
		{
			message: "No updatable fields provided",
		},
	);

// Create a new provider key
const create = createRoute({
	method: "post",
	path: "/provider",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createProviderKeySchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						providerKey: providerKeyPublicSchema.openapi({}),
					}),
				},
			},
			description: "Provider key created successfully.",
		},
	},
});

keysProvider.openapi(create, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const {
		provider,
		token,
		vaultRef,
		name,
		description,
		baseUrl,
		options,
		organizationId,
		usageLimit,
		allowedModels: requestedAllowedModels,
		forwardCacheControl,
		...rateLimitInput
	} = c.req.valid("json");

	const allowedModels = normalizeAllowedModels(requestedAllowedModels);

	// Verify the user has access to this organization
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: organizationId,
			},
		},
		with: {
			organization: {
				with: {
					projects: {
						columns: { id: true },
						where: { status: { ne: "deleted" } },
						limit: 1,
					},
				},
			},
		},
	});

	if (!userOrgs.length || !userOrgs[0]?.organization?.projects.length) {
		throw new HTTPException(403, {
			message:
				"You don't have access to this organization or it has no projects",
		});
	}

	// Provider (BYOK) keys are an org-level resource; project-scoped "developer"
	// members cannot manage them.
	const creatorRole = userOrgs[0]?.role;
	if (creatorRole !== "owner" && creatorRole !== "admin") {
		throw new HTTPException(403, {
			message: "Only organization owners and admins can manage provider keys",
		});
	}

	if (vaultRef && userOrgs[0]?.organization?.status !== "active") {
		throw new HTTPException(403, {
			message: "This organization is not active.",
		});
	}
	if (vaultRef && (provider === "custom" || baseUrl || options)) {
		throw new HTTPException(400, {
			message:
				"Vault keys require a built-in provider with its default endpoint.",
		});
	}

	if (
		provider !== "custom" &&
		!(await getEffectiveProviders()).some((entry) => entry.id === provider)
	) {
		throw new HTTPException(400, { message: "Invalid or inactive provider." });
	}
	if (name !== undefined && provider !== "custom") {
		throw new HTTPException(400, {
			message: "name can only be set on custom provider keys",
		});
	}
	if (forwardCacheControl !== undefined && provider !== "custom") {
		throw new HTTPException(400, {
			message: "forwardCacheControl can only be set on custom provider keys",
		});
	}
	if (provider === "custom") {
		assertCustomProviderEnterprise(userOrgs[0]?.organization);
		if (!name || !baseUrl) {
			throw new HTTPException(400, {
				message: "Custom providers require both a name and base URL",
			});
		}
	}

	if (
		provider === "cloudflare" &&
		!baseUrl &&
		!options?.cloudflare_account_id
	) {
		throw new HTTPException(400, {
			message: "Cloudflare keys require an account ID",
		});
	}

	// Stealth providers have no default base URL and an undisclosed platform, so
	// users can't self-configure a working key for them. They are hidden from the
	// UI selector; reject here too as defense in depth against direct API calls.
	if (provider !== "custom" && isStealthProvider(provider as ProviderId)) {
		throw new HTTPException(400, {
			message: `Provider ${provider} cannot be configured with a provider key`,
		});
	}

	if (baseUrl) {
		if (provider !== "custom") {
			// A catalogue provider is reached at its published endpoint, derived from
			// the key's own settings (an Azure resource, a Bedrock region). A base URL
			// would replace that endpoint wholesale, which the hosted service does not
			// offer on any plan; only custom providers are defined by their URL.
			if (!isProviderBaseUrlOverrideAllowed()) {
				throw new HTTPException(400, {
					message: PROVIDER_BASE_URL_OVERRIDE_DISABLED_MESSAGE,
				});
			}
			assertEnterpriseFeature(userOrgs[0]?.organization, "Custom base URLs");
		}
		await assertProviderBaseUrlAllowed(baseUrl);
	}

	if (provider === "custom" && name) {
		await assertCustomProviderNameAvailable(organizationId, name);
	}

	if (allowedModels) {
		assertAllowedModelsSupported(provider);
		await validateAllowedModels(provider, allowedModels, options);
	}
	await validateModelRateLimits(
		provider,
		normalizeModelRateLimits(rateLimitInput.modelRateLimits),
		options,
	);

	// A restricted key is probed with one of its own allowed models instead of
	// the provider's default validation model: users restrict a key precisely
	// because the upstream account only has some models, so probing the default
	// would reject exactly the keys the restriction exists for. When no allowed
	// model can answer a chat completion (image/embedding-only lists) there is
	// nothing to probe with. Only inline keys may skip the live check.
	const pinnedValidationModel = pickAllowedValidationModel(
		provider,
		allowedModels,
		options,
	);
	const skipLiveValidation = !!allowedModels && !pinnedValidationModel;
	if (vaultRef && skipLiveValidation) {
		throw new HTTPException(400, {
			message:
				"Vault keys require an allowed model that supports live validation.",
		});
	}

	const providerKeyId = shortid();
	const userToken = vaultRef
		? await resolveVaultReference(vaultRef, organizationId, provider).catch(
				rejectUnavailableVault,
			)
		: token;
	if (!userToken) {
		throw new HTTPException(400, { message: "API key is required" });
	}
	const vault = vaultRef
		? encryptVaultReferenceForStorage(
				vaultRef,
				providerKeyId,
				organizationId,
				provider,
			)
		: undefined;
	const validationSignal = vault ? AbortSignal.timeout(10_000) : undefined;

	let validationResult;
	try {
		const isTestEnv =
			process.env.NODE_ENV === "test" && process.env.E2E_TEST !== "true";
		// Skip validation for custom providers as they don't have predefined models
		const airsideValidation =
			provider === "custom"
				? undefined
				: await validateAirsideKey(
						provider,
						userToken,
						baseUrl,
						allowedModels,
						vault
							? { abortSignal: validationSignal, skipEnvVars: true }
							: undefined,
					);
		if (airsideValidation) {
			validationResult = airsideValidation;
		} else if (provider === "custom" || skipLiveValidation) {
			validationResult = { valid: true };
		} else {
			validationResult = await validateProviderKey(
				provider as ProviderId,
				userToken,
				baseUrl,
				isTestEnv && !vault,
				options,
				pinnedValidationModel,
				validationSignal,
				!!vault,
			);
		}
	} catch (error) {
		if (vault) {
			throw new HTTPException(400, {
				message: "Could not validate the vault credential.",
			});
		}
		throw new HTTPException(500, {
			message: redactToken(
				error instanceof Error ? error.message : "Failed to validate API key",
				userToken,
			),
		});
	}

	if (
		validationResult.error ||
		(vault && (!validationResult.valid || !validationResult.model))
	) {
		if (vault) {
			throw new HTTPException(400, {
				message: "Could not validate the vault credential.",
			});
		}
		// validateProviderKey already redacts but belt-and-suspenders: any
		// future code path that populates validationResult.error must not be
		// allowed to leak the plaintext token via logs or the 400 response body.
		const errorMessage = redactToken(
			validationResult.error ?? "Upstream server error",
			userToken,
		);
		logger.warn("Provider key validation failed", {
			provider,
			model: validationResult.model ?? "unknown",
			statusCode: validationResult.statusCode ?? "none",
			error: errorMessage,
		});

		const statusPart = validationResult.statusCode
			? ` (status ${validationResult.statusCode})`
			: "";
		const modelPart = validationResult.model
			? ` using model ${validationResult.model}`
			: "";
		// The provider never answered, so the key was never judged: saying it was
		// rejected would send the user off replacing a perfectly good key. The
		// endpoint is derived from the submitted base URL / options, so this is a
		// problem with the request, hence 400 rather than a 5xx.
		if (validationResult.unreachable) {
			throw new HTTPException(400, {
				message: `Could not reach provider ${provider}${modelPart}: ${errorMessage}`,
			});
		}
		// A 401 is an auth or entitlement failure, so "try again later" is the
		// wrong advice — the key will keep failing until it is replaced or the
		// account is granted access. The provider's own message distinguishes the
		// two (a bad token vs. a valid token without access to the model), so
		// surface it rather than guessing.
		if (validationResult.statusCode === 401) {
			throw new HTTPException(400, {
				message: `Provider ${provider} rejected the key${modelPart}${statusPart}. Make sure the key is correct and that your account has access to that model. Provider response: ${errorMessage}`,
			});
		}
		throw new HTTPException(400, {
			message: `Error from provider ${provider}: ${errorMessage}${statusPart}${modelPart}. Please try again later or contact support.`,
		});
	}

	if (!validationResult.valid) {
		throw new HTTPException(400, {
			message: `Invalid API key. Please make sure the key is correct.`,
		});
	}

	// A Vertex API key without a project ID would use the project-less
	// endpoint, which does not serve every model. Store the key's own project
	// so requests use `projects/<n>/locations/global` from the start.
	const vertexApiKeyProject =
		provider === "google-vertex" &&
		!baseUrl &&
		!options?.google_vertex_project_id &&
		!(process.env.NODE_ENV === "test" && process.env.E2E_TEST !== "true")
			? await resolveVertexApiKeyProject(userToken)
			: undefined;
	const storedOptions = vertexApiKeyProject
		? { ...options, google_vertex_project_id: vertexApiKeyProject }
		: options;

	const [providerKey] = await cdb
		.insert(tables.providerKey)
		.values({
			id: providerKeyId,
			...(vault ??
				encryptProviderKeyForStorage(userToken, providerKeyId, organizationId)),
			organizationId,
			provider,
			name,
			description: description || null,
			baseUrl,
			options: storedOptions,
			usageLimit: usageLimit ?? null,
			allowedModels,
			// New custom keys forward by default; the column default (false) keeps
			// keys created before this setting existed on the old behaviour.
			forwardCacheControl:
				provider === "custom" ? (forwardCacheControl ?? true) : false,
			...providerKeyRateLimitUpdates(rateLimitInput),
		})
		.returning();

	await logAuditEvent({
		organizationId,
		userId: user.id,
		action: "provider_key.create",
		resourceType: "provider_key",
		resourceId: providerKey.id,
		metadata: {
			provider,
			hasCustomBaseUrl: !!baseUrl,
			...(vault && { credentialSource: "vault" }),
			allowedModels,
			...(providerKey.modelRateLimits && {
				modelRateLimits: providerKey.modelRateLimits,
			}),
			...(providerKey.forwardCacheControl && { forwardCacheControl: true }),
		},
	});

	return c.json({
		providerKey: toPublicProviderKey(providerKey),
	});
});

// List all provider keys
const list = createRoute({
	method: "get",
	path: "/provider",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						providerKeys: z.array(providerKeyPublicSchema).openapi({}),
					}),
				},
			},
			description: "List of provider keys.",
		},
	},
});

keysProvider.openapi(list, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	// Reads are member-level so every org member (including project-scoped
	// developers) can see which providers/custom models are available; tokens
	// are masked and all mutations stay owner/admin-gated.
	const organizationIds = await getActiveUserOrganizationIds(user.id);

	if (!organizationIds.length) {
		return c.json({ providerKeys: [] });
	}

	// Get all provider keys for these organizations, in the order the gateway
	// will try them: manual position first (NULLs last, so unpositioned keys
	// keep their historical age order), then createdAt/id.
	const providerKeys = await db.query.providerKey.findMany({
		where: {
			organizationId: {
				in: organizationIds,
			},
		},
		orderBy: {
			provider: "asc",
			sortOrder: "asc",
			createdAt: "asc",
			id: "asc",
		},
	});

	return c.json({
		providerKeys: providerKeys.map(toPublicProviderKey),
	});
});

// List provider keys with minimal fields (provider + status only)
const listActive = createRoute({
	method: "get",
	path: "/provider/active",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						providerKeys: z
							.array(
								z.object({
									provider: z.string(),
									status: z.enum(["active", "inactive", "deleted"]).nullable(),
								}),
							)
							.openapi({}),
					}),
				},
			},
			description: "List of provider keys with minimal fields.",
		},
	},
});

keysProvider.openapi(listActive, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	// Member-level read: exposes only provider ids and status.
	const organizationIds = await getActiveUserOrganizationIds(user.id);

	if (!organizationIds.length) {
		return c.json({ providerKeys: [] });
	}

	const providerKeys = await db.query.providerKey.findMany({
		where: {
			organizationId: {
				in: organizationIds,
			},
			status: {
				eq: "active",
			},
		},
		columns: {
			provider: true,
			status: true,
		},
	});

	return c.json({
		providerKeys: providerKeys.map((key) => ({
			provider: key.provider,
			status: publicProviderKeyStatus(key.status),
		})),
	});
});

// Soft-delete a provider key
const deleteKey = createRoute({
	method: "delete",
	path: "/provider/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Provider key deleted successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Provider key not found.",
		},
	},
});

keysProvider.openapi(deleteKey, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	// Get all active organization IDs the user has access to
	const organizationIds = await getAdminOrganizationIds(user.id);

	// Find the provider key
	const providerKey = await db.query.providerKey.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: organizationIds,
			},
		},
	});

	if (!providerKey) {
		throw new HTTPException(404, {
			message: "Provider key not found",
		});
	}

	assertOrganizationProviderKey(providerKey);

	if (isRemovedProviderKeyStatus(providerKey.status)) {
		return c.json({
			message: "Provider key deleted successfully",
		});
	}

	// Conversations whose replayed reasoning only this key can verify keep
	// using it through the grace period; nothing else routes to it.
	const status = deletedProviderKeyStatus(providerKey);
	await cdb
		.update(tables.providerKey)
		.set({
			status,
			deletionRequestedAt: status === "pending_deletion" ? new Date() : null,
		})
		.where(eq(tables.providerKey.id, id));

	await logAuditEvent({
		organizationId: providerKey.organizationId,
		userId: user.id,
		action: "provider_key.delete",
		resourceType: "provider_key",
		resourceId: id,
		metadata: {
			provider: providerKey.provider,
		},
	});

	return c.json({
		message: "Provider key deleted successfully",
	});
});

// Update provider key status
const updateStatus = createRoute({
	method: "patch",
	path: "/provider/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateProviderKeyStatusSchema,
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
						providerKey: providerKeyPublicSchema.openapi({}),
					}),
				},
			},
			description: "Provider key status updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Provider key not found.",
		},
	},
});

keysProvider.openapi(updateStatus, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const {
		status,
		name,
		description,
		customModelsOnly,
		forwardCacheControl,
		complianceAttestation,
		usageLimit,
		allowedModels: requestedAllowedModels,
		...rateLimitInput
	} = c.req.valid("json");
	const rateLimitUpdates = providerKeyRateLimitUpdates(rateLimitInput);

	// Get all active organization IDs the user has access to
	const organizationIds = await getAdminOrganizationIds(user.id);

	// Find the provider key
	const providerKey = await db.query.providerKey.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: organizationIds,
			},
		},
		with: {
			organization: true,
		},
	});

	if (!providerKey || isRemovedProviderKeyStatus(providerKey.status)) {
		throw new HTTPException(404, {
			message: "Provider key not found",
		});
	}

	assertOrganizationProviderKey(providerKey);

	const editsConfiguration =
		name !== undefined ||
		description !== undefined ||
		customModelsOnly !== undefined ||
		forwardCacheControl !== undefined ||
		complianceAttestation !== undefined ||
		usageLimit !== undefined ||
		Object.keys(rateLimitUpdates).length > 0 ||
		requestedAllowedModels !== undefined;
	if (providerKey.provider === "custom" && editsConfiguration) {
		assertCustomProviderEnterprise(providerKey.organization);
	}

	if (name !== undefined) {
		if (providerKey.provider !== "custom") {
			throw new HTTPException(400, {
				message: "name can only be changed on custom provider keys",
			});
		}

		if (name !== providerKey.name) {
			await assertCustomProviderNameAvailable(providerKey.organizationId, name);
		}
	}

	if (customModelsOnly !== undefined) {
		if (providerKey.provider !== "custom") {
			throw new HTTPException(400, {
				message: "customModelsOnly can only be set on custom provider keys",
			});
		}
	}

	if (forwardCacheControl !== undefined && providerKey.provider !== "custom") {
		throw new HTTPException(400, {
			message: "forwardCacheControl can only be set on custom provider keys",
		});
	}

	// Only the catalogue is checked here, not the key upstream: a PATCH cannot
	// change the token, and narrowing which models a key serves never makes an
	// already-working key fail. Blocking the edit on a live probe would also
	// stand in the way of the case the restriction exists for — a key whose
	// account lost access to some models, which the user is fixing right now.
	const allowedModels =
		requestedAllowedModels === undefined
			? undefined
			: normalizeAllowedModels(requestedAllowedModels);
	if (allowedModels) {
		assertAllowedModelsSupported(providerKey.provider);
		await validateAllowedModels(
			providerKey.provider,
			allowedModels,
			providerKey.options ?? undefined,
		);
	}

	if (rateLimitUpdates.modelRateLimits !== undefined) {
		await validateModelRateLimits(
			providerKey.provider,
			rateLimitUpdates.modelRateLimits,
			providerKey.options ?? undefined,
			providerKey.modelRateLimits,
		);
	}

	if (complianceAttestation !== undefined) {
		if (providerKey.provider !== "custom") {
			throw new HTTPException(400, {
				message:
					"complianceAttestation can only be set on custom provider keys",
			});
		}
	}

	// Re-enabling an over-limit key without raising or clearing the limit would
	// just get it re-deactivated by the worker on its next attributed batch —
	// reject it so the user sees why instead of watching it flip back.
	if (status === "active") {
		const effectiveLimit =
			usageLimit !== undefined ? usageLimit : providerKey.usageLimit;
		if (
			effectiveLimit !== null &&
			new Decimal(providerKey.usage).greaterThanOrEqualTo(effectiveLimit)
		) {
			throw new HTTPException(400, {
				message:
					"This provider key has reached its spend limit. Raise or clear the limit to re-enable it.",
			});
		}

		if (isVaultProviderKey(providerKey)) {
			if (providerKey.organization?.status !== "active") {
				throw new HTTPException(403, {
					message: "This organization is not active.",
				});
			}
			await resolveProviderKey(
				providerKey,
				providerKey.organizationId,
				providerKey.provider,
			).catch(rejectUnavailableVault);
		}

		// Keys stored before their options were validated can carry a value the
		// gateway cannot build an endpoint from; re-enabling one would fail
		// every request routed to it.
		const storedOptions = endpointHostOptionsSchema.safeParse(
			providerKey.options ?? {},
		);
		if (!storedOptions.success) {
			const issues = storedOptions.error.issues
				.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
				.join("; ");
			throw new HTTPException(400, {
				message: `This provider key's settings are invalid (${issues}). Delete it and add it again.`,
			});
		}
	}

	const updates: {
		status?: "active" | "inactive";
		name?: string;
		description?: string | null;
		customModelsOnly?: boolean;
		forwardCacheControl?: boolean;
		complianceAttestation?: ProviderKeyComplianceAttestation | null;
		usageLimit?: string | null;
		allowedModels?: string[] | null;
		maxRpm?: number | null;
		maxRpd?: number | null;
		maxTpm?: number | null;
		maxTpd?: number | null;
		rateLimitMode?: "strict" | "soft" | "lax";
		modelRateLimits?: ProviderKeyModelRateLimits | null;
	} = { ...rateLimitUpdates };
	if (status !== undefined) {
		updates.status = status;
	}
	if (allowedModels !== undefined) {
		updates.allowedModels = allowedModels;
	}
	if (usageLimit !== undefined) {
		updates.usageLimit = usageLimit;
	}
	if (name !== undefined) {
		updates.name = name;
	}
	if (description !== undefined) {
		updates.description = description || null;
	}
	if (customModelsOnly !== undefined) {
		updates.customModelsOnly = customModelsOnly;
	}
	if (forwardCacheControl !== undefined) {
		updates.forwardCacheControl = forwardCacheControl;
	}
	if (complianceAttestation !== undefined) {
		updates.complianceAttestation = stampComplianceAttestation(
			complianceAttestation,
			user.id,
		);
	}

	// Update the provider key. The status predicate keeps a DELETE that lands
	// between the read above and this write from being undone (e.g. a status
	// edit flipping a "pending_deletion" key back to "active").
	const [updatedProviderKey] = await cdb
		.update(tables.providerKey)
		.set(updates)
		.where(
			and(
				eq(tables.providerKey.id, id),
				notInArray(tables.providerKey.status, [
					...REMOVED_PROVIDER_KEY_STATUSES,
				]),
			),
		)
		.returning();

	if (!updatedProviderKey) {
		throw new HTTPException(404, {
			message: "Provider key not found",
		});
	}

	const changes: Record<string, { old: unknown; new: unknown }> =
		providerKeyRateLimitChanges(providerKey, rateLimitUpdates);
	if (status !== undefined && providerKey.status !== status) {
		changes.status = { old: providerKey.status, new: status };
	}
	if (name !== undefined && providerKey.name !== name) {
		changes.name = { old: providerKey.name, new: name };
	}
	if (
		description !== undefined &&
		providerKey.description !== (description || null)
	) {
		changes.description = {
			old: providerKey.description,
			new: description || null,
		};
	}
	if (
		customModelsOnly !== undefined &&
		providerKey.customModelsOnly !== customModelsOnly
	) {
		changes.customModelsOnly = {
			old: providerKey.customModelsOnly,
			new: customModelsOnly,
		};
	}
	if (
		forwardCacheControl !== undefined &&
		providerKey.forwardCacheControl !== forwardCacheControl
	) {
		changes.forwardCacheControl = {
			old: providerKey.forwardCacheControl,
			new: forwardCacheControl,
		};
	}
	if (complianceAttestation !== undefined) {
		changes.complianceAttestation = {
			old: providerKey.complianceAttestation ?? null,
			new: updates.complianceAttestation ?? null,
		};
	}
	if (usageLimit !== undefined && providerKey.usageLimit !== usageLimit) {
		changes.usageLimit = { old: providerKey.usageLimit, new: usageLimit };
	}
	if (
		allowedModels !== undefined &&
		(providerKey.allowedModels ?? []).join(",") !==
			(allowedModels ?? []).join(",")
	) {
		changes.allowedModels = {
			old: providerKey.allowedModels,
			new: allowedModels,
		};
	}

	if (Object.keys(changes).length > 0) {
		await logAuditEvent({
			organizationId: providerKey.organizationId,
			userId: user.id,
			action: "provider_key.update",
			resourceType: "provider_key",
			resourceId: id,
			metadata: {
				provider: providerKey.provider,
				changes,
			},
		});
	}

	return c.json({
		message: "Provider key updated",
		providerKey: toPublicProviderKey(updatedProviderKey),
	});
});

const reorderSchema = z.object({
	organizationId: z.string(),
	provider: z.string(),
	/**
	 * Complete ordered list of the scope's non-deleted provider-key ids, primary
	 * first. Must match the scope's current membership exactly: a mismatch means
	 * the client's list is stale (a key was added or removed while dragging), and
	 * silently reshuffling around it would demote a key nobody chose to demote.
	 */
	providerKeyIds: z.array(z.string()).min(1).max(100),
});

const reorder = createRoute({
	method: "put",
	path: "/provider/order",
	request: {
		body: {
			content: {
				"application/json": {
					schema: reorderSchema,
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
						providerKeys: z.array(providerKeyPublicSchema).openapi({}),
					}),
				},
			},
			description: "Provider keys reordered.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Duplicate ids.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "Provider key not found.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({ message: z.string() }),
				},
			},
			description: "The submitted order is out of date.",
		},
	},
});

/**
 * Sets the order the gateway tries an organization's keys for one provider.
 *
 * The gateway treats the first key as primary and only moves off it when that
 * key is excluded, unhealthy, or materially worse on uptime, so this is how an
 * operator promotes a key.
 *
 * Note for `custom`: `unique(organizationId, name)` means each custom provider
 * has exactly one key, so ordering there only affects how the dashboard lists
 * them — it cannot change which key serves a request.
 */
keysProvider.openapi(reorder, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { organizationId, provider, providerKeyIds } = c.req.valid("json");

	if (new Set(providerKeyIds).size !== providerKeyIds.length) {
		throw new HTTPException(400, {
			message: "providerKeyIds contains duplicate ids",
		});
	}

	const organizationIds = await getAdminOrganizationIds(user.id);
	if (!organizationIds.includes(organizationId)) {
		// Same message as an unknown key: a non-member must not be able to tell
		// "this organization exists" from "it does not".
		throw new HTTPException(404, { message: "Provider key not found" });
	}

	// Authoritative membership, read uncached: a cached set could omit a key
	// added moments ago and turn a valid request into a spurious 409.
	const scopeKeys = await db.query.providerKey.findMany({
		where: {
			organizationId: { eq: organizationId },
			provider: { eq: provider },
			managed: { eq: false },
			status: { notIn: [...REMOVED_PROVIDER_KEY_STATUSES] },
		},
		columns: { id: true, sortOrder: true, createdAt: true },
	});

	const scopeIds = new Set(scopeKeys.map((key) => key.id));
	if (providerKeyIds.some((id) => !scopeIds.has(id))) {
		throw new HTTPException(404, { message: "Provider key not found" });
	}
	if (providerKeyIds.length !== scopeKeys.length) {
		// A key was added or removed while the user was dragging. Reject rather
		// than reshuffle around it: any rule for placing the missing key would
		// silently demote something nobody chose to demote. The client refetches
		// on error and the user retries against the real list.
		throw new HTTPException(409, {
			message: "Provider key order is out of date",
		});
	}

	// One statement, deliberately not a transaction: Drizzle invalidates the
	// cache before commit, so a transaction leaves a window where a gateway read
	// can repopulate Redis with the pre-reorder rows. A single autocommit UPDATE
	// closes that window and fires exactly one invalidation.
	const updated = await cdb
		.update(tables.providerKey)
		.set({
			sortOrder: sql`CASE ${tables.providerKey.id} ${sql.join(
				providerKeyIds.map(
					(id, index) => sql`WHEN ${id} THEN ${sql.raw(String(index))}`,
				),
				sql` `,
			)} END`,
		})
		.where(
			and(
				inArray(tables.providerKey.id, providerKeyIds),
				eq(tables.providerKey.organizationId, organizationId),
				eq(tables.providerKey.provider, provider),
				eq(tables.providerKey.managed, false),
				notInArray(tables.providerKey.status, [
					...REMOVED_PROVIDER_KEY_STATUSES,
				]),
			),
		)
		.returning();

	const previousOrder = [...scopeKeys]
		.sort(
			(a, b) =>
				(a.sortOrder ?? Number.MAX_SAFE_INTEGER) -
					(b.sortOrder ?? Number.MAX_SAFE_INTEGER) ||
				a.createdAt.getTime() - b.createdAt.getTime() ||
				a.id.localeCompare(b.id),
		)
		.map((key) => key.id);

	if (previousOrder.join(",") !== providerKeyIds.join(",")) {
		await logAuditEvent({
			organizationId,
			userId: user.id,
			action: "provider_key.reorder",
			resourceType: "provider_key",
			metadata: {
				provider,
				changes: { order: { old: previousOrder, new: providerKeyIds } },
			},
		});
	}

	const byId = new Map(updated.map((row) => [row.id, row]));
	return c.json({
		message: "Provider key order updated",
		providerKeys: providerKeyIds
			.map((id) => byId.get(id))
			.filter((row): row is (typeof updated)[number] => row !== undefined)
			.map(toPublicProviderKey),
	});
});

export default keysProvider;
