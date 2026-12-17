import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	assertApiKeyExpiryChangeAllowed,
	assertApiKeyReactivationAllowed,
	isApiKeyLifetimeCompliant,
	resolveNewApiKeyExpiry,
} from "@/lib/api-key-lifetime.js";
import { readApiKeyMask } from "@/lib/api-key-mask.js";
import { generateApiKeyToken, rollApiKey } from "@/lib/api-key-roll.js";
import {
	apiKeyUsagePeriods,
	apiKeyUsagePeriodWindow,
	getApiKeyUsageStats,
} from "@/lib/api-key-usage-stats.js";
import {
	CLI_CODE_CHALLENGE_PATTERN,
	issueCliAuthCode,
} from "@/lib/cli-auth-code.js";
import { dayKeyField, resolveDateRange } from "@/lib/date-range.js";
import {
	assertEnterpriseForIpCidrRule,
	createIamRuleSchema,
	iamRuleStatusEnum,
	iamRuleTypeEnum,
	iamRuleValueSchema,
	validateIamRuleInput,
} from "@/lib/iam-rules.js";
import { notifyOrgLimit } from "@/lib/org-limit-alerts.js";
import { platformKeyMode } from "@/lib/platform-secret-auth.js";
import {
	assertEnterpriseForCompliancePolicy,
	providerCompliancePolicySchema,
	assertCanManageCompliancePolicy,
	assertApiKeyComplianceWritesEnabled,
} from "@/lib/provider-compliance-policy.js";
import {
	insertBudgetedKey,
	rejectMisplacedBudgets,
	scopedBudgetsSchema,
	scopedBudgetRoutes,
	type ScopedBudgetInput,
} from "@/lib/scoped-budgets.js";
import {
	getUserProjectIds,
	userHasProjectAccess,
} from "@/utils/authorization.js";
import { createRoute } from "@/utils/create-route.js";
import { timezoneQueryField } from "@/utils/timezone.js";

import { logAuditEvent } from "@llmgateway/audit";
import {
	and,
	apiKeyPeriodDurationMaxValues,
	apiKeyPeriodDurationUnits,
	cdb,
	db,
	deleteBatchCredentialsForApiKeys,
	eq,
	getApiKeyCurrentPeriodState,
	isValidApiKeyPeriodDuration,
	mostRestrictiveApiKeyLimits,
	resolveMemberBudgetPolicies,
	shortid,
	tables,
	validateApiKeyLimitsWithinMemberBudget,
	type ApiKeyPeriodDurationUnit,
	type InferSelectModel,
	type MemberBudgetOwner,
	inArray,
	isNull,
	ne,
	sql,
	type SQL,
} from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import { hasOrganizationEnterpriseAccess } from "@llmgateway/shared/enterprise-license";
import { maskToken } from "@llmgateway/shared/mask-token";
import {
	apiKeyDeactivatorRole,
	canManageProject,
	canReactivateApiKey,
	isOrganizationAdmin,
	type ApiKeyDeactivatorRole,
} from "@llmgateway/shared/organization-roles";

import type { ServerTypes } from "@/vars.js";
import type { ProviderCompliancePolicy } from "@llmgateway/models";
import type { Context } from "hono";

/**
 * Error for a status-guarded key write that matched no row: 409 when the key
 * still exists (another request changed its status), else 404.
 */
export async function apiKeyChangedOrMissingError(
	id: string,
): Promise<HTTPException> {
	const current = await db.query.apiKey.findFirst({
		where: { id: { eq: id }, status: { ne: "deleted" } },
		columns: { id: true },
	});
	return current
		? new HTTPException(409, {
				message:
					"The API key was changed by another request. Reload it and try again.",
			})
		: new HTTPException(404, { message: "API key not found" });
}

/**
 * Write condition for an activation validated against a key snapshot: the
 * status, and the expiry when the request keeps it, must still match so a
 * concurrent change cannot slip past the expiry and lifetime checks.
 */
export function apiKeyActivationGuard(
	snapshot: { status: string | null; expiresAt: Date | null },
	keepsExpiry: boolean,
): SQL | undefined {
	const expiryColumn = tables.apiKey.expiresAt;
	return and(
		snapshot.status
			? sql`${tables.apiKey.status} = ${snapshot.status}`
			: undefined,
		keepsExpiry
			? snapshot.expiresAt
				? sql`date_trunc('milliseconds', ${expiryColumn}) = ${snapshot.expiresAt.toISOString()}::timestamp`
				: isNull(expiryColumn)
			: undefined,
	);
}

/**
 * Write condition for a reactivation by a member with deactivation authority
 * `actor`: the key's recorded deactivation must not outrank it at write time,
 * so a concurrent admin deactivation is never overridden.
 */
export function apiKeyReactivationRoleGuard(
	actor: ApiKeyDeactivatorRole | null,
): SQL | undefined {
	const column = tables.apiKey.deactivatedByRole;
	switch (actor) {
		case "admin":
			return undefined;
		case "project_admin":
			return sql`${column} IS DISTINCT FROM 'admin'`;
		case null:
			return isNull(column);
	}
}

/**
 * Recorded deactivation for a write by `actor`, computed at write time so a
 * concurrent stronger deactivation is never weakened.
 */
export function apiKeyDeactivationRoleValue(
	actor: ApiKeyDeactivatorRole | null,
): SQL {
	const column = tables.apiKey.deactivatedByRole;
	switch (actor) {
		case "admin":
			return sql`'admin'`;
		case "project_admin":
			return sql`CASE WHEN ${column} = 'admin' THEN 'admin' ELSE 'project_admin' END`;
		case null:
			return sql`${column}`;
	}
}

function adminDeactivatedMessage(
	deactivatedByRole: ApiKeyDeactivatorRole | null,
): string {
	return deactivatedByRole === "admin"
		? "An organization admin deactivated this API key. Only an organization owner or admin can reactivate it."
		: "A project admin deactivated this API key. Only a project admin or organization owner or admin can reactivate it.";
}

export const keysApi = new OpenAPIHono<ServerTypes>();

export function isPlaygroundApiKey(apiKey: {
	kind: "regular" | "playground";
}): boolean {
	return apiKey.kind === "playground";
}

export function assertApiKeyIsUserManaged(apiKey: {
	kind: "regular" | "playground";
}): void {
	if (isPlaygroundApiKey(apiKey)) {
		throw new HTTPException(403, {
			message: "The playground API key is managed automatically.",
		});
	}
}

// DevPass orgs have exactly one key, created and rolled via /dev-plans.
export function assertOrgAllowsManualApiKeys(organization: {
	kind: string;
}): void {
	if (organization.kind === "devpass") {
		throw new HTTPException(403, {
			message:
				"DevPass includes a single API key. Roll it from the DevPass dashboard instead.",
		});
	}
}

type ApiKeyRecord = InferSelectModel<typeof tables.apiKey>;
export type ApiKeyLimitConfig = Pick<
	ApiKeyRecord,
	| "usageLimit"
	| "periodUsageLimit"
	| "periodUsageDurationValue"
	| "periodUsageDurationUnit"
>;
export type PartialApiKeyLimitConfig = Partial<ApiKeyLimitConfig>;
type ApiKeyResponseRecord = Omit<ApiKeyRecord, "token"> & {
	token?: string | null;
	creator?: {
		id: string;
		name: string | null;
		email: string;
	} | null;
	iamRules?: Array<{
		id: string;
		createdAt: Date;
		updatedAt: Date;
		apiKeyId: string;
		ruleType:
			| "allow_models"
			| "deny_models"
			| "allow_pricing"
			| "deny_pricing"
			| "allow_providers"
			| "deny_providers"
			| "allow_ip_cidrs"
			| "deny_ip_cidrs";
		ruleValue: {
			models?: string[];
			providers?: string[];
			pricingType?: "free" | "paid";
			maxInputPrice?: number;
			maxOutputPrice?: number;
			ipCidrs?: string[];
		};
		status: "active" | "inactive";
	}>;
};

const apiKeyPeriodDurationUnitSchema = z.enum(apiKeyPeriodDurationUnits);
const nonNegativeDecimalPattern = /^\d+(?:\.\d+)?$/;

function normalizeNullableString(value: unknown): unknown {
	if (value === undefined || value === null) {
		return null;
	}

	if (typeof value !== "string") {
		return value;
	}

	const trimmedValue = value.trim();
	return trimmedValue === "" ? null : trimmedValue;
}

export function createNullableLimitSchema(fieldLabel: string) {
	return z.preprocess(
		normalizeNullableString,
		z
			.string()
			.refine((value) => nonNegativeDecimalPattern.test(value), {
				message: `${fieldLabel} must be a non-negative number.`,
			})
			.nullable(),
	);
}

const nullableApiKeyPeriodDurationValueSchema = z.number().int().nullable();
const nullableApiKeyPeriodDurationUnitSchema =
	apiKeyPeriodDurationUnitSchema.nullable();

const createApiKeyPeriodConfigFieldsSchema = {
	periodUsageLimit: createNullableLimitSchema("Period usage limit")
		.optional()
		.default(null),
	periodUsageDurationValue: nullableApiKeyPeriodDurationValueSchema
		.optional()
		.default(null),
	periodUsageDurationUnit: nullableApiKeyPeriodDurationUnitSchema
		.optional()
		.default(null),
} as const;

const updateApiKeyPeriodConfigFieldsSchema = {
	periodUsageLimit: createNullableLimitSchema("Period usage limit").optional(),
	periodUsageDurationValue: nullableApiKeyPeriodDurationValueSchema.optional(),
	periodUsageDurationUnit: nullableApiKeyPeriodDurationUnitSchema.optional(),
} as const;

const apiKeyPeriodConfigSchema = z
	.object({
		periodUsageLimit: createNullableLimitSchema("Period usage limit"),
		periodUsageDurationValue: nullableApiKeyPeriodDurationValueSchema,
		periodUsageDurationUnit: nullableApiKeyPeriodDurationUnitSchema,
	})
	.superRefine(validateApiKeyPeriodConfig);

function validateApiKeyPeriodConfig(
	value: {
		periodUsageLimit: string | null;
		periodUsageDurationValue: number | null;
		periodUsageDurationUnit: ApiKeyPeriodDurationUnit | null;
	},
	ctx: z.RefinementCtx,
) {
	const hasPeriodLimit = value.periodUsageLimit !== null;
	const hasDurationValue = value.periodUsageDurationValue !== null;
	const hasDurationUnit = value.periodUsageDurationUnit !== null;

	if (!hasPeriodLimit && (hasDurationValue || hasDurationUnit)) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			path: ["periodUsageLimit"],
			message:
				"Period usage limit is required when a time window is configured.",
		});
	}

	if (hasPeriodLimit && (!hasDurationValue || !hasDurationUnit)) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			path: ["periodUsageDurationValue"],
			message:
				"Both a duration value and unit are required for period usage limits.",
		});
		return;
	}

	if (
		value.periodUsageDurationValue !== null &&
		value.periodUsageDurationUnit
	) {
		const maxValue =
			apiKeyPeriodDurationMaxValues[value.periodUsageDurationUnit];

		if (
			!isValidApiKeyPeriodDuration(
				value.periodUsageDurationValue,
				value.periodUsageDurationUnit,
			)
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["periodUsageDurationValue"],
				message: `Duration must be between 1 and ${maxValue} ${value.periodUsageDurationUnit}${maxValue === 1 ? "" : "s"}.`,
			});
		}
	}
}

function serializeApiKey<T extends ApiKeyResponseRecord>(apiKey: T) {
	const {
		token: _token,
		tokenHash: _tokenHash,
		budgetScopes: _budgetScopes,
		...publicApiKey
	} = apiKey;
	const currentPeriod = getApiKeyCurrentPeriodState(apiKey);

	return {
		...publicApiKey,
		currentPeriodUsage: currentPeriod.usage,
		currentPeriodStartedAt: currentPeriod.startedAt,
		currentPeriodResetAt: currentPeriod.resetAt,
	};
}

export function hasPeriodConfigChanged(
	apiKey: ApiKeyRecord,
	config: {
		periodUsageLimit: string | null;
		periodUsageDurationValue: number | null;
		periodUsageDurationUnit: ApiKeyPeriodDurationUnit | null;
	},
): boolean {
	return (
		apiKey.periodUsageLimit !== config.periodUsageLimit ||
		apiKey.periodUsageDurationValue !== config.periodUsageDurationValue ||
		apiKey.periodUsageDurationUnit !== config.periodUsageDurationUnit
	);
}

export function buildApiKeyLimitAuditChanges(
	previous: ApiKeyLimitConfig,
	next: ApiKeyLimitConfig,
) {
	const changes: Record<string, { old: unknown; new: unknown }> = {};

	if (previous.usageLimit !== next.usageLimit) {
		changes.usageLimit = {
			old: previous.usageLimit,
			new: next.usageLimit,
		};
	}

	if (previous.periodUsageLimit !== next.periodUsageLimit) {
		changes.periodUsageLimit = {
			old: previous.periodUsageLimit,
			new: next.periodUsageLimit,
		};
	}

	if (previous.periodUsageDurationValue !== next.periodUsageDurationValue) {
		changes.periodUsageDurationValue = {
			old: previous.periodUsageDurationValue,
			new: next.periodUsageDurationValue,
		};
	}

	if (previous.periodUsageDurationUnit !== next.periodUsageDurationUnit) {
		changes.periodUsageDurationUnit = {
			old: previous.periodUsageDurationUnit,
			new: next.periodUsageDurationUnit,
		};
	}

	return changes;
}

export function mergeApiKeyLimitConfig(
	current: ApiKeyLimitConfig,
	update: PartialApiKeyLimitConfig,
): ApiKeyLimitConfig {
	return {
		usageLimit:
			update.usageLimit === undefined ? current.usageLimit : update.usageLimit,
		periodUsageLimit:
			update.periodUsageLimit === undefined
				? current.periodUsageLimit
				: update.periodUsageLimit,
		periodUsageDurationValue:
			update.periodUsageDurationValue === undefined
				? current.periodUsageDurationValue
				: update.periodUsageDurationValue,
		periodUsageDurationUnit:
			update.periodUsageDurationUnit === undefined
				? current.periodUsageDurationUnit
				: update.periodUsageDurationUnit,
	};
}

export function parseApiKeyPeriodConfig(config: ApiKeyLimitConfig) {
	const parsedConfig = apiKeyPeriodConfigSchema.safeParse({
		periodUsageLimit: config.periodUsageLimit,
		periodUsageDurationValue: config.periodUsageDurationValue,
		periodUsageDurationUnit: config.periodUsageDurationUnit,
	});

	if (!parsedConfig.success) {
		throw new HTTPException(400, {
			message:
				parsedConfig.error.issues[0]?.message ??
				"Invalid API key period limit configuration.",
		});
	}
}

// Create a schema for API key responses
// Using z.object directly instead of createSelectSchema due to compatibility issues
const apiKeySchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	token: z.string(),
	description: z.string(),
	kind: z.enum(["regular", "playground"]),
	status: z.enum(["active", "inactive", "deleted"]).nullable(),
	deactivatedByRole: z.enum(["admin", "project_admin"]).nullable().openapi({
		description:
			"Set while an organization owner/admin ('admin') or project admin ('project_admin') holds the key deactivated; only that role or higher can reactivate it.",
	}),
	usageLimit: z.string().nullable(),
	usage: z.string(),
	periodUsageLimit: z.string().nullable(),
	periodUsageDurationValue: z.number().int().nullable(),
	periodUsageDurationUnit: apiKeyPeriodDurationUnitSchema.nullable(),
	currentPeriodUsage: z.string(),
	currentPeriodStartedAt: z.date().nullable(),
	currentPeriodResetAt: z.date().nullable(),
	expiresAt: z.date().nullable(),
	projectId: z.string(),
	providerCompliancePolicy: providerCompliancePolicySchema.nullable(),
	createdBy: z.string(),
	creator: z
		.object({
			id: z.string(),
			name: z.string().nullable(),
			email: z.string(),
		})
		.nullable()
		.optional(),
	iamRules: z
		.array(
			z.object({
				id: z.string(),
				createdAt: z.date(),
				updatedAt: z.date(),
				ruleType: z.enum([
					"allow_models",
					"deny_models",
					"allow_pricing",
					"deny_pricing",
					"allow_providers",
					"deny_providers",
					"allow_ip_cidrs",
					"deny_ip_cidrs",
				]),
				ruleValue: z.object({
					models: z.array(z.string()).optional(),
					providers: z.array(z.string()).optional(),
					pricingType: z.enum(["free", "paid"]).optional(),
					maxInputPrice: z.number().optional(),
					maxOutputPrice: z.number().optional(),
					ipCidrs: z.array(z.string()).optional(),
				}),
				status: z.enum(["active", "inactive"]),
			}),
		)
		.optional(),
});

// Schema for creating a new API key
const createApiKeyFieldsSchema = z.object({
	description: z.string().trim().min(1).max(255),
	projectId: z.string().trim().min(1),
	usageLimit: createNullableLimitSchema("Usage limit").optional().default(null),

	expiresAt: z.string().datetime().nullable().optional().default(null).openapi({
		description:
			"ISO 8601 timestamp when the key expires (TTL). The worker disables the key once this time passes; the gateway also rejects it immediately. Omit or null for a key that never expires; when the organization sets a maximum key lifetime, omitting it defaults to that maximum and a later date is rejected.",
	}),
	providerCompliancePolicy: providerCompliancePolicySchema
		.nullable()
		.optional()
		.openapi({
			description:
				"Additional key constraints, composed restrictively with the organization policy at runtime; cannot relax the organization floor. Null inherits the organization policy.",
		}),
	...createApiKeyPeriodConfigFieldsSchema,
});

const createApiKeySchema = createApiKeyFieldsSchema.superRefine(
	validateApiKeyPeriodConfig,
);

const memberBudgetConstraintsSchema = z.object({
	usageLimit: z.string().nullable(),
	periodUsageLimit: z.string().nullable(),
	periodUsageDurationValue: z.number().int().nullable(),
	periodUsageDurationUnit: apiKeyPeriodDurationUnitSchema.nullable(),
});

const listedApiKeySchema = apiKeySchema.omit({ token: true }).extend({
	maskedToken: z.string(),
	ownerBudget: memberBudgetConstraintsSchema.nullable(),
	periodUsage: z.string().nullable().openapi({
		description:
			"Spend inside the requested period; null when the period is 'all' (use usage).",
	}),
	periodRequestCount: z.number().int().nullable().openapi({
		description:
			"Requests inside the requested period; null when the period is 'all'.",
	}),
	lastUsedAt: z.date().nullable().openapi({
		description: "Start of the latest hour in which the key served a request.",
	}),
	exceedsMaxLifetime: z.boolean().openapi({
		description:
			"True when the organization sets a maximum key lifetime and this key expires later than it allows, or never. Such keys keep working; give them a compliant expiry.",
	}),
});

// Schema for listing API keys
const listApiKeysQuerySchema = z.object({
	projectId: z.string().optional().openapi({
		description: "Filter API keys by project ID",
	}),
	organizationId: z.string().optional().openapi({
		description:
			"List the API keys of every project in the organization (owners and admins only). Cannot be combined with projectId.",
	}),
	period: z.enum(apiKeyUsagePeriods).optional().openapi({
		description:
			"Usage window for periodUsage and periodRequestCount. Defaults to 'all'. Ignored when from and to are set.",
	}),
	from: dayKeyField.optional().openapi({
		description:
			"First day (YYYY-MM-DD) of a custom usage window, in timezone. Requires to.",
	}),
	to: dayKeyField.optional().openapi({
		description:
			"Last day (YYYY-MM-DD, inclusive) of a custom usage window, in timezone. Requires from.",
	}),
	timezone: timezoneQueryField.openapi({
		description: "IANA timezone for from and to. Defaults to UTC.",
	}),
	filter: z.enum(["mine", "all"]).optional().openapi({
		description:
			"Filter by creator: 'mine' for your keys, 'all' for all keys (admins/owners only)",
	}),
});

// Schema for updating an API key status and/or metadata
const updateApiKeyStatusSchema = z.object({
	status: z.enum(["active", "inactive"]).optional(),
	providerCompliancePolicy: providerCompliancePolicySchema
		.nullable()
		.optional()
		.openapi({
			description:
				"Additional key constraints, composed restrictively with the organization policy at runtime. Null clears the key policy, including after an enterprise downgrade; omit to leave unchanged.",
		}),
	expiresAt: z.string().datetime().nullable().optional().openapi({
		description:
			"ISO 8601 timestamp when the key expires (TTL). Required to reactivate a key whose TTL has already passed; pass null to remove the TTL. Omit to leave the existing expiry unchanged. Under an organization maximum key lifetime, the expiry cannot be removed or set beyond that maximum, and reactivation requires a compliant expiry.",
	}),
	description: z.string().trim().min(1).max(255).optional().openapi({
		description: "New display name for the API key. Omit to leave unchanged.",
	}),
});

// Schema for updating an API key usage limit
const updateApiKeyUsageLimitSchema = z
	.object({
		usageLimit: createNullableLimitSchema("Usage limit").optional(),
		...updateApiKeyPeriodConfigFieldsSchema,
	})
	.strict();

const platformKeySchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	description: z.string(),
	status: z.enum(["active", "inactive", "deleted"]).nullable(),
	projectId: z.string(),
	createdBy: z.string(),
	maskedToken: z.string(),
	mode: z.enum(["live", "test"]),
});

const listPlatformKeysQuerySchema = z.object({
	projectId: z.string().trim().min(1),
});

const createPlatformKeySchema = z.object({
	projectId: z.string().trim().min(1),
	description: z
		.string()
		.trim()
		.min(1)
		.max(255)
		.optional()
		.default("SDK platform secret"),
	// Mint a Stripe-sandbox (test-mode) secret key. Sessions and wallets minted
	// from it are fully segregated from live data and can only spend on free
	// models, so developers can test top-ups without real charges.
	test: z.boolean().optional().default(false),
});

async function assertPlatformKeyAdminAccess(
	userId: string,
	projectId: string,
	{
		requirePaymentsSdkPreview = false,
	}: { requirePaymentsSdkPreview?: boolean } = {},
) {
	const project = await db.query.project.findFirst({
		where: {
			id: { eq: projectId },
		},
		with: {
			organization: true,
		},
	});

	if (!project || project.status === "deleted") {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: project.organizationId },
		},
	});

	if (!userOrg) {
		throw new HTTPException(403, {
			message: "You don't have access to this project",
		});
	}

	if (
		!canManageProject(userOrg.role) ||
		!(await userHasProjectAccess(userId, projectId))
	) {
		throw new HTTPException(403, {
			message: "Only project admins can manage platform keys",
		});
	}

	if (!project.organization) {
		throw new HTTPException(404, {
			message: "Organization not found",
		});
	}

	// The Payments SDK is a preview feature that must be opted into directly in
	// the database. Minting platform secrets is what lets a project actually use
	// the SDK, so gate it on the same flag rather than relying on the dashboard
	// button being disabled.
	if (requirePaymentsSdkPreview && !project.paymentsSdkEnabled) {
		throw new HTTPException(403, {
			message:
				"The Payments SDK is currently in preview and opt-in only. Contact us to enable it for your project.",
		});
	}

	return project;
}

const listPlatformKeys = createRoute({
	method: "get",
	path: "/platform",
	request: {
		query: listPlatformKeysQuerySchema,
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						platformKeys: z.array(platformKeySchema).openapi({}),
					}),
				},
			},
			description: "List SDK platform keys for a project.",
		},
	},
});

keysApi.openapi(listPlatformKeys, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId } = c.req.valid("query");
	await assertPlatformKeyAdminAccess(user.id, projectId);

	const platformKeys = await db.query.apiKey.findMany({
		where: {
			projectId: { eq: projectId },
			keyType: { eq: "platform_secret" },
			status: { ne: "deleted" },
		},
	});

	return c.json({
		platformKeys: platformKeys.map((platformKey) => ({
			id: platformKey.id,
			createdAt: platformKey.createdAt,
			updatedAt: platformKey.updatedAt,
			description: platformKey.description,
			status: platformKey.status,
			projectId: platformKey.projectId,
			createdBy: platformKey.createdBy,
			maskedToken: readApiKeyMask(platformKey),
			mode: platformKeyMode(readApiKeyMask(platformKey)),
		})),
	});
});

const createPlatformKey = createRoute({
	method: "post",
	path: "/platform",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createPlatformKeySchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						platformKey: platformKeySchema
							.extend({
								token: z.string(),
							})
							.openapi({}),
					}),
				},
			},
			description: "SDK platform key created successfully.",
		},
	},
});

keysApi.openapi(createPlatformKey, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId, description, test } = c.req.valid("json");
	const project = await assertPlatformKeyAdminAccess(user.id, projectId, {
		requirePaymentsSdkPreview: true,
	});
	const token = `sk_${test ? "test" : "live"}_${shortid(40)}`;

	const [platformKey] = await cdb
		.insert(tables.apiKey)
		.values({
			...hashApiKeyForStorage(token),
			projectId,
			description,
			keyType: "platform_secret",
			createdBy: user.id,
		})
		.returning();

	await logAuditEvent({
		organizationId: project.organizationId,
		userId: user.id,
		action: "api_key.create",
		resourceType: "api_key",
		resourceId: platformKey.id,
		metadata: {
			resourceName: description,
			projectId,
			keyType: "platform_secret",
		},
	});

	return c.json({
		platformKey: {
			id: platformKey.id,
			createdAt: platformKey.createdAt,
			updatedAt: platformKey.updatedAt,
			description: platformKey.description,
			status: platformKey.status,
			projectId: platformKey.projectId,
			createdBy: platformKey.createdBy,
			maskedToken: maskToken(token),
			mode: platformKeyMode(token),
			token,
		},
	});
});

const deletePlatformKey = createRoute({
	method: "delete",
	path: "/platform/{id}",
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
			description: "SDK platform key deleted successfully.",
		},
	},
});

keysApi.openapi(deletePlatformKey, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const platformKey = await db.query.apiKey.findFirst({
		where: {
			id: { eq: id },
			keyType: { eq: "platform_secret" },
			status: { ne: "deleted" },
		},
	});

	if (!platformKey) {
		throw new HTTPException(404, {
			message: "Platform key not found",
		});
	}

	const project = await assertPlatformKeyAdminAccess(
		user.id,
		platformKey.projectId,
	);

	// Delete through the cached client so onMutate busts the gateway's cached
	// token lookups; otherwise the deleted key keeps authenticating until the
	// cache expires.
	await cdb
		.update(tables.apiKey)
		.set({
			status: "deleted",
		})
		.where(eq(tables.apiKey.id, id));

	await logAuditEvent({
		organizationId: project.organizationId,
		userId: user.id,
		action: "api_key.delete",
		resourceType: "api_key",
		resourceId: id,
		metadata: {
			resourceName: platformKey.description,
			projectId: platformKey.projectId,
			keyType: "platform_secret",
		},
	});

	return c.json({
		message: "Platform key deleted successfully",
	});
});

export const iamRuleSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	apiKeyId: z.string(),
	ruleType: iamRuleTypeEnum,
	ruleValue: iamRuleValueSchema,
	status: iamRuleStatusEnum,
});

// Org-wide cap on active developer API keys. An explicit `organization.apiKeyLimit`
// override (set by admins) always takes precedence over these plan defaults.
export function resolveApiKeyLimit(
	organizationId: string | null | undefined,
	plan: string | null | undefined,
	apiKeyLimit: number | null | undefined,
): number {
	if (
		plan === "enterprise" &&
		!hasOrganizationEnterpriseAccess(organizationId, plan)
	) {
		return 5;
	}
	if (apiKeyLimit !== null && apiKeyLimit !== undefined) {
		return apiKeyLimit;
	}
	return hasOrganizationEnterpriseAccess(organizationId, plan)
		? 500
		: plan === "pro"
			? 20
			: 5;
}

type ApiKeyPlanOrganization = Pick<
	InferSelectModel<typeof tables.organization>,
	"id" | "plan" | "apiKeyLimit"
>;

/**
 * An organization's non-deleted projects and the active developer keys across
 * them. Platform, LLM SDK aggregate, and playground session keys are excluded.
 */
async function getOrgActiveApiKeyUsage(
	organizationId: string,
): Promise<{ projectIds: string[]; activeKeyCount: number }> {
	const orgProjects = await db.query.project.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { ne: "deleted" },
		},
		columns: { id: true },
	});
	const projectIds = orgProjects.map((p) => p.id);
	if (!projectIds.length) {
		return { projectIds, activeKeyCount: 0 };
	}
	const orgActiveKeys = await db.query.apiKey.findMany({
		where: {
			projectId: { in: projectIds },
			status: { eq: "active" },
			keyType: { eq: "user" },
			kind: { ne: "playground" },
		},
		columns: { id: true },
	});
	return { projectIds, activeKeyCount: orgActiveKeys.length };
}

async function countOrgActiveApiKeys(organizationId: string): Promise<number> {
	return (await getOrgActiveApiKeyUsage(organizationId)).activeKeyCount;
}

function apiKeyLimitReachedError(maxApiKeys: number): HTTPException {
	return new HTTPException(400, {
		message: `API key limit reached. Maximum ${maxApiKeys} active API keys per organization. Contact us at contact@llmgateway.io to unlock more.`,
	});
}

// The cap is org-wide, so currentCount counts active developer keys across ALL
// of the org's projects, not just the selected one.
async function getApiKeyPlanLimits(organization: ApiKeyPlanOrganization) {
	const plan = organization.plan as "free" | "pro" | "enterprise";
	return {
		currentCount: await countOrgActiveApiKeys(organization.id),
		maxKeys: resolveApiKeyLimit(
			organization.id,
			plan,
			organization.apiKeyLimit,
		),
		plan,
	};
}

// Create a new API key
const create = createRoute({
	method: "post",
	path: "/api",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createApiKeySchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						apiKey: apiKeySchema
							.omit({ token: true })
							.extend({
								token: z.string(),
							})
							.openapi({}),
					}),
				},
			},
			description: "API key created successfully.",
		},
	},
});

export interface CreateApiKeyInput {
	description: string;
	providerCompliancePolicy?: ProviderCompliancePolicy | null;
	usageLimit?: string | null;
	scopedBudgets?: ScopedBudgetInput;
	periodUsageLimit?: string | null;
	periodUsageDurationValue?: number | null;
	periodUsageDurationUnit?: ApiKeyPeriodDurationUnit | null;
	expiresAt?: Date | string | null;
}

interface MemberBudgetColumns {
	role: "owner" | "admin" | "project_admin" | "developer";
	maxApiKeys: number | null;
	usageLimit: string | null;
	periodUsageLimit: string | null;
	periodUsageDurationValue: number | null;
	periodUsageDurationUnit: ApiKeyPeriodDurationUnit | null;
	team?: {
		maxApiKeys: number | null;
		usageLimit: string | null;
		periodUsageLimit: string | null;
		periodUsageDurationValue: number | null;
		periodUsageDurationUnit: ApiKeyPeriodDurationUnit | null;
	} | null;
}

interface OrgDeveloperDefaultColumns {
	defaultDeveloperMaxApiKeys: number | null;
	defaultDeveloperUsageLimit: string | null;
	defaultDeveloperPeriodUsageLimit: string | null;
	defaultDeveloperPeriodUsageDurationValue: number | null;
	defaultDeveloperPeriodUsageDurationUnit: ApiKeyPeriodDurationUnit | null;
}

function memberBudgetPolicies(
	membership: MemberBudgetColumns,
	organization: OrgDeveloperDefaultColumns,
) {
	return resolveMemberBudgetPolicies(
		membership.role,
		{
			maxApiKeys: membership.maxApiKeys,
			usageLimit: membership.usageLimit,
			periodUsageLimit: membership.periodUsageLimit,
			periodUsageDurationValue: membership.periodUsageDurationValue,
			periodUsageDurationUnit: membership.periodUsageDurationUnit,
		},
		{
			defaultDeveloperMaxApiKeys: organization.defaultDeveloperMaxApiKeys,
			defaultDeveloperUsageLimit: organization.defaultDeveloperUsageLimit,
			defaultDeveloperPeriodUsageLimit:
				organization.defaultDeveloperPeriodUsageLimit,
			defaultDeveloperPeriodUsageDurationValue:
				organization.defaultDeveloperPeriodUsageDurationValue,
			defaultDeveloperPeriodUsageDurationUnit:
				organization.defaultDeveloperPeriodUsageDurationUnit,
		},
		membership.team ?? null,
	);
}

/**
 * Reject a proposed API-key limit that would exceed the key owner's effective
 * member budget (their own caps, or the org-wide default developer caps that
 * SSO-provisioned members inherit). The gateway enforces the member budget
 * first at request time regardless, but keeping a key's own limit at or below
 * the member limit keeps the configured numbers honest. No-op when the member
 * has no budget.
 */
function assertApiKeyLimitsWithinMemberBudget(
	membership: MemberBudgetColumns | null | undefined,
	organization: OrgDeveloperDefaultColumns,
	keyLimits: ApiKeyLimitConfig,
	owner: MemberBudgetOwner = "self",
): void {
	if (!membership) {
		return;
	}

	const policies = memberBudgetPolicies(membership, organization);

	for (const { budget } of policies) {
		const error = validateApiKeyLimitsWithinMemberBudget(
			{
				usageLimit: keyLimits.usageLimit,
				periodUsageLimit: keyLimits.periodUsageLimit,
				periodUsageDurationValue: keyLimits.periodUsageDurationValue,
				periodUsageDurationUnit: keyLimits.periodUsageDurationUnit,
			},
			budget,
			owner,
		);
		if (error) {
			throw new HTTPException(400, { message: error });
		}
	}
}

/**
 * Effective member budget of each key's creator, keyed by API key id. The limits
 * editor is shown to owners/admins for keys they did not create, so it has to
 * validate against the creator's budget rather than the viewer's own — otherwise
 * the dialog accepts a value the PATCH route then rejects.
 */
async function resolveApiKeyOwnerBudgets(
	apiKeys: Pick<ApiKeyRecord, "id" | "projectId" | "createdBy">[],
	userOrgs: {
		organization?:
			| (OrgDeveloperDefaultColumns & {
					id: string;
					projects: { id: string }[];
			  })
			| null;
	}[],
): Promise<Map<string, ApiKeyLimitConfig>> {
	const budgets = new Map<string, ApiKeyLimitConfig>();

	if (!apiKeys.length) {
		return budgets;
	}

	const orgByProjectId = new Map<
		string,
		OrgDeveloperDefaultColumns & { id: string }
	>();
	for (const userOrg of userOrgs) {
		const organization = userOrg.organization;
		if (!organization) {
			continue;
		}
		for (const project of organization.projects) {
			orgByProjectId.set(project.id, organization);
		}
	}

	const memberships = await db.query.userOrganization.findMany({
		where: {
			userId: { in: [...new Set(apiKeys.map((key) => key.createdBy))] },
			organizationId: {
				in: [...new Set([...orgByProjectId.values()].map((org) => org.id))],
			},
		},
		columns: {
			userId: true,
			organizationId: true,
			role: true,
			maxApiKeys: true,
			usageLimit: true,
			periodUsageLimit: true,
			periodUsageDurationValue: true,
			periodUsageDurationUnit: true,
		},
		with: {
			team: {
				columns: {
					maxApiKeys: true,
					usageLimit: true,
					periodUsageLimit: true,
					periodUsageDurationValue: true,
					periodUsageDurationUnit: true,
				},
			},
		},
	});
	const membershipByMember = new Map(
		memberships.map((membership) => [
			`${membership.userId}:${membership.organizationId}`,
			membership,
		]),
	);

	for (const key of apiKeys) {
		const organization = orgByProjectId.get(key.projectId);
		const membership = organization
			? membershipByMember.get(`${key.createdBy}:${organization.id}`)
			: undefined;
		if (!organization || !membership) {
			continue;
		}

		budgets.set(
			key.id,
			mostRestrictiveApiKeyLimits(
				memberBudgetPolicies(membership, organization).map(
					({ budget }) => budget,
				),
			),
		);
	}

	return budgets;
}

export async function createApiKeyForProject(
	projectId: string,
	userId: string,
	input: CreateApiKeyInput,
	options: { skipAccessCheck?: boolean } = {},
) {
	const {
		description,
		usageLimit,
		periodUsageLimit,
		periodUsageDurationValue,
		periodUsageDurationUnit,
	} = input;

	const requestedExpiresAt =
		input.expiresAt === undefined || input.expiresAt === null
			? null
			: new Date(input.expiresAt);

	if (!options.skipAccessCheck) {
		const projectIds = await getUserProjectIds(userId);

		if (!projectIds.length) {
			throw new HTTPException(400, {
				message: "No organizations found for user",
			});
		}

		if (!projectIds.includes(projectId)) {
			throw new HTTPException(403, {
				message: "You don't have access to this project",
			});
		}
	}

	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId } },
		with: { organization: true },
	});

	if (!project?.organization) {
		throw new HTTPException(404, {
			message: "Project or organization not found",
		});
	}

	assertOrgAllowsManualApiKeys(project.organization);
	const expiresAt = resolveNewApiKeyExpiry(
		project.organization,
		requestedExpiresAt,
	);
	assertEnterpriseForCompliancePolicy(
		input.providerCompliancePolicy,
		project.organization,
	);

	const { projectIds: orgProjectIds, activeKeyCount: orgActiveApiKeyCount } =
		await getOrgActiveApiKeyUsage(project.organization.id);

	const maxApiKeys = resolveApiKeyLimit(
		project.organization.id,
		project.organization.plan,
		project.organization.apiKeyLimit,
	);

	if (orgActiveApiKeyCount >= maxApiKeys) {
		await notifyOrgLimit(project.organization.id, {
			limit: "api_keys",
			projectId: project.id,
			maxApiKeys,
		});
		throw apiKeyLimitReachedError(maxApiKeys);
	}

	// Enforce the per-member active-key cap. The creator's own per-member cap
	// wins; for developers with no explicit cap the org-wide default developer
	// cap applies.
	const creatorMembership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: project.organization.id },
		},
		columns: {
			role: true,
			maxApiKeys: true,
			usageLimit: true,
			periodUsageLimit: true,
			periodUsageDurationValue: true,
			periodUsageDurationUnit: true,
		},
		with: {
			team: {
				columns: {
					maxApiKeys: true,
					usageLimit: true,
					periodUsageLimit: true,
					periodUsageDurationValue: true,
					periodUsageDurationUnit: true,
				},
			},
		},
	});

	assertCanManageCompliancePolicy(
		input.providerCompliancePolicy,
		creatorMembership?.role,
	);

	assertApiKeyComplianceWritesEnabled(input.providerCompliancePolicy);

	// A key's limits must stay at or below the creator's effective member budget.
	// Skipped for programmatic (master-key) creation, which has no interactive
	// member context; the gateway still enforces the member budget at request time.
	if (!options.skipAccessCheck) {
		assertApiKeyLimitsWithinMemberBudget(
			creatorMembership,
			project.organization,
			{
				usageLimit: usageLimit ?? null,
				periodUsageLimit: periodUsageLimit ?? null,
				periodUsageDurationValue: periodUsageDurationValue ?? null,
				periodUsageDurationUnit: periodUsageDurationUnit ?? null,
			},
		);
	}

	const maxApiKeyPolicies = creatorMembership
		? memberBudgetPolicies(creatorMembership, project.organization)
				.map(({ budget }) => budget.maxApiKeys)
				.filter((value): value is number => value !== null)
		: [];
	const effectiveMaxApiKeys = maxApiKeyPolicies.length
		? Math.min(...maxApiKeyPolicies)
		: null;

	if (typeof effectiveMaxApiKeys === "number") {
		const memberActiveKeys = await db.query.apiKey.findMany({
			where: {
				createdBy: { eq: userId },
				status: { eq: "active" },
				keyType: { eq: "user" },
				kind: { ne: "playground" },
				projectId: { in: orgProjectIds },
			},
			columns: { id: true },
		});

		if (memberActiveKeys.length >= effectiveMaxApiKeys) {
			throw new HTTPException(400, {
				message: `You have reached your limit of ${effectiveMaxApiKeys} active API keys set by an organization admin.`,
			});
		}
	}

	const token = generateApiKeyToken();

	const [apiKey] = await insertBudgetedKey(
		{
			...hashApiKeyForStorage(token),
			projectId,
			description,
			usageLimit,
			periodUsageLimit,
			periodUsageDurationValue,
			periodUsageDurationUnit,
			expiresAt,
			createdBy: userId,
			providerCompliancePolicy: input.providerCompliancePolicy ?? null,
		},
		project.organization,
		creatorMembership?.role,
		input.scopedBudgets,
	);

	await logAuditEvent({
		organizationId: project.organization.id,
		userId,
		action: "api_key.create",
		resourceType: "api_key",
		resourceId: apiKey.id,
		metadata: {
			resourceName: description,
			projectId,
			usageLimit,
			scopedBudgets: input.scopedBudgets,
			periodUsageLimit,
			periodUsageDurationValue,
			periodUsageDurationUnit,
			expiresAt: expiresAt?.toISOString() ?? null,
			providerCompliancePolicy: input.providerCompliancePolicy ?? null,
		},
	});

	return { apiKey, token };
}

async function issueKey(
	c: Context<ServerTypes>,
	{
		projectId,
		...rest
	}: z.infer<typeof createApiKeySchema> & { scopedBudgets?: ScopedBudgetInput },
) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { apiKey, token } = await createApiKeyForProject(
		projectId,
		user.id,
		rest,
	);

	return c.json(
		{
			apiKey: {
				...serializeApiKey(apiKey),
				token,
			},
		},
		200,
	);
}

keysApi.openapi(create, async (c) => {
	await rejectMisplacedBudgets(c);
	return await issueKey(c, c.req.valid("json"));
});

const createScoped = createRoute({
	method: "post",
	path: "/api/scoped",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createApiKeyFieldsSchema
						.extend({ scopedBudgets: scopedBudgetsSchema })
						.superRefine(validateApiKeyPeriodConfig),
				},
			},
		},
	},
	responses: create.responses,
});

keysApi.openapi(createScoped, (c) => issueKey(c, c.req.valid("json")));

// Create an API key for a coding CLI's browser login. The response carries a
// one-time code, not the key; the CLI redeems it at /public/cli-auth/token.
const createCliCode = createRoute({
	method: "post",
	path: "/cli-code",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createApiKeyFieldsSchema
						.extend({
							codeChallenge: z.string().regex(CLI_CODE_CHALLENGE_PATTERN),
						})
						.superRefine(validateApiKeyPeriodConfig),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						apiKeyId: z.string(),
						code: z.string(),
					}),
				},
			},
			description: "API key created; redeem the code from the CLI.",
		},
	},
});

keysApi.openapi(createCliCode, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	await rejectMisplacedBudgets(c);
	const { projectId, codeChallenge, ...rest } = c.req.valid("json");

	const { apiKey, token } = await createApiKeyForProject(
		projectId,
		user.id,
		rest,
	);
	const code = await issueCliAuthCode({
		token,
		codeChallenge,
		expiresAt: apiKey.expiresAt,
	});

	return c.json({ apiKeyId: apiKey.id, code });
});

// List all API keys
const list = createRoute({
	method: "get",
	path: "/api",
	request: {
		query: listApiKeysQuerySchema,
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						apiKeys: z.array(listedApiKeySchema).openapi({}),
						planLimits: z
							.object({
								currentCount: z.number(),
								maxKeys: z.number(),
								plan: z.enum(["free", "pro", "enterprise"]),
							})
							.optional(),
						period: z
							.enum([...apiKeyUsagePeriods, "custom"] as const)
							.optional(),
						userRole: z.enum(["owner", "admin", "project_admin", "developer"]),
					}),
				},
			},
			description: "List of API keys with plan limits and user role.",
		},
	},
});

keysApi.openapi(list, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const query = c.req.valid("query");
	const { projectId, organizationId, filter, period = "all" } = query;

	if (projectId && organizationId) {
		throw new HTTPException(400, {
			message: "Pass either projectId or organizationId, not both",
		});
	}

	if (Boolean(query.from) !== Boolean(query.to)) {
		throw new HTTPException(400, {
			message: "from and to must be provided together",
		});
	}
	if (query.from && query.to && query.from > query.to) {
		throw new HTTPException(400, { message: "from must not be after to" });
	}
	const customRange =
		query.from && query.to
			? resolveDateRange(query.from, query.to, query.timezone ?? "UTC")
			: null;
	const usagePeriod = customRange ? "custom" : period;
	const usageWindow = customRange
		? { start: customRange.startDate, end: customRange.endDate }
		: apiKeyUsagePeriodWindow(period);

	// Get the user's projects and role
	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: {
				with: {
					projects: true,
				},
			},
		},
	});

	if (!userOrgs.length) {
		if (organizationId) {
			throw new HTTPException(403, {
				message: "You don't have access to this organization",
			});
		}
		return c.json({ apiKeys: [], userRole: "developer" });
	}

	// Get all project IDs the user has access to
	const projectIds = await getUserProjectIds(user.id);

	if (projectId && !projectIds.includes(projectId)) {
		throw new HTTPException(403, {
			message: "You don't have access to this project",
		});
	}

	// Projects where the user is a "developer" member: developers may only ever
	// see their OWN keys, regardless of whether the listing is project-scoped.
	const developerProjectIds = new Set(
		userOrgs
			.filter((org) => org.role === "developer")
			.flatMap((org) =>
				org
					.organization!.projects.filter(
						(project) => project.status !== "deleted",
					)
					.map((project) => project.id),
			),
	);

	// Determine user's role and the organization whose plan limits apply
	let userRole: "owner" | "admin" | "project_admin" | "developer" = "developer";
	let scopedProjectIds = projectIds;
	let planOrganization: ApiKeyPlanOrganization | null = null;

	if (organizationId) {
		// The organization-wide view spans every project, so only owners and
		// admins (who can already reach all of them) may use it.
		const membership = userOrgs.find(
			(org) => org.organizationId === organizationId,
		);
		if (
			!membership?.organization ||
			membership.organization.status === "deleted" ||
			!isOrganizationAdmin(membership.role)
		) {
			throw new HTTPException(403, {
				message:
					"Only organization owners and admins can list all organization API keys",
			});
		}
		userRole = membership.role;
		planOrganization = membership.organization;
		scopedProjectIds = membership.organization.projects
			.filter((project) => project.status !== "deleted")
			.map((project) => project.id);
	} else if (projectId) {
		scopedProjectIds = [projectId];
		const userOrg = userOrgs.find((org) =>
			org.organization?.projects.some((project) => project.id === projectId),
		);
		if (userOrg?.organization) {
			userRole = userOrg.role;
			planOrganization = userOrg.organization;
		}
	}

	const shouldFilterByCreator = filter === "mine";

	const fetchedApiKeys = scopedProjectIds.length
		? await db.query.apiKey.findMany({
				where: {
					projectId: {
						in: scopedProjectIds,
					},
					// Hide platform and LLM SDK aggregate keys from the dashboard.
					keyType: { eq: "user" },
					...(shouldFilterByCreator && {
						createdBy: {
							eq: user.id,
						},
					}),
				},
				with: {
					iamRules: true,
					creator: {
						columns: {
							id: true,
							name: true,
							email: true,
						},
					},
				},
				orderBy: { createdAt: "desc" },
			})
		: [];

	const apiKeys = fetchedApiKeys.filter(
		(key) =>
			key.createdBy === user.id || !developerProjectIds.has(key.projectId),
	);

	const [ownerBudgets, usageStats, planLimits] = await Promise.all([
		resolveApiKeyOwnerBudgets(apiKeys, userOrgs),
		getApiKeyUsageStats(
			apiKeys.filter((key) => key.status !== "deleted").map((key) => key.id),
			usageWindow,
		),
		planOrganization ? getApiKeyPlanLimits(planOrganization) : undefined,
	]);

	const organizationByProjectId = new Map(
		userOrgs.flatMap((userOrg) =>
			userOrg.organization
				? userOrg.organization.projects.map(
						(project) => [project.id, userOrg.organization!] as const,
					)
				: [],
		),
	);

	return c.json({
		apiKeys: apiKeys.map((key) => {
			const stats = usageStats.get(key.id);
			return {
				...serializeApiKey(key),
				maskedToken: readApiKeyMask(key),
				exceedsMaxLifetime: !isApiKeyLifetimeCompliant(
					organizationByProjectId.get(key.projectId),
					key,
				),
				ownerBudget: isPlaygroundApiKey(key)
					? null
					: (ownerBudgets.get(key.id) ?? null),
				periodUsage: stats?.periodUsage ?? (usageWindow ? "0" : null),
				periodRequestCount:
					stats?.periodRequestCount ?? (usageWindow ? 0 : null),
				lastUsedAt: stats?.lastUsedAt ?? null,
			};
		}),
		planLimits,
		period: usagePeriod,
		userRole,
	});
});

interface MutableApiKeyAccess {
	apiKey: ApiKeyRecord;
	organizationId: string;
	organization: InferSelectModel<typeof tables.organization> | null;
	organizationRole: string | undefined;
	/** Developers may only change keys they created; other roles any key. */
	canMutate: boolean;
}

/**
 * Load the keys a user can reach (RBAC-aware project access) together with the
 * permission to change them. Shared by the single and bulk mutation routes so
 * both apply the same rules. Keys outside the user's projects and deleted keys
 * are omitted.
 */
async function loadMutableApiKeys(
	userId: string,
	ids: string[],
): Promise<Map<string, MutableApiKeyAccess>> {
	const access = new Map<string, MutableApiKeyAccess>();
	const uniqueIds = [...new Set(ids)];
	if (!uniqueIds.length) {
		return access;
	}

	const [userOrgs, projectIds] = await Promise.all([
		db.query.userOrganization.findMany({
			where: { userId: { eq: userId } },
			with: { organization: true },
		}),
		getUserProjectIds(userId),
	]);
	if (!projectIds.length) {
		return access;
	}

	const apiKeys = await db.query.apiKey.findMany({
		where: {
			id: { in: uniqueIds },
			projectId: { in: projectIds },
			status: { ne: "deleted" },
		},
		with: { project: true },
	});

	for (const { project, ...apiKey } of apiKeys) {
		if (!project) {
			continue;
		}
		const userOrg = userOrgs.find(
			(org) => org.organizationId === project.organizationId,
		);
		if (!userOrg) {
			continue;
		}
		access.set(apiKey.id, {
			apiKey,
			organizationId: project.organizationId,
			organization: userOrg?.organization ?? null,
			organizationRole: userOrg?.role,
			canMutate: !(
				userOrg?.role === "developer" && apiKey.createdBy !== userId
			),
		});
	}

	return access;
}

keysApi.route(
	"/api",
	scopedBudgetRoutes(async (c, id) => {
		const user = c.get("user");
		if (!user) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		const access = (await loadMutableApiKeys(user.id, [id])).get(id);
		if (
			!access ||
			access.apiKey.keyType !== "user" ||
			!isOrganizationAdmin(access.organizationRole)
		) {
			throw new HTTPException(404, { message: "API key not found" });
		}
		assertApiKeyIsUserManaged(access.apiKey);
		return {
			key: access.apiKey,
			organizationId: access.organizationId,
			userId: user.id,
		};
	}),
);

const bulkApiKeyActions = ["deactivate", "reactivate", "delete"] as const;
type BulkApiKeyAction = (typeof bulkApiKeyActions)[number];

const bulkApiKeyFailureMessages = {
	not_found: "API key not found",
	playground: "The playground API key is managed automatically.",
	forbidden: "You don't have permission to modify this API key",
	expired:
		"Its TTL has passed. Reactivate it individually with a new expiration date.",
	lifetime_policy:
		"It expires later than the organization's maximum key lifetime allows, or never. Reactivate it individually with a compliant expiration date.",
	devpass:
		"DevPass includes a single API key. Roll it from the DevPass dashboard instead.",
	limit_reached: "The organization's active API key limit is reached.",
	admin_deactivated:
		"An admin deactivated it. Only a member with at least that role can reactivate it.",
} as const;
type BulkApiKeyFailureReason = keyof typeof bulkApiKeyFailureMessages;

const bulkTargetStatus: Record<
	BulkApiKeyAction,
	"active" | "inactive" | "deleted"
> = {
	deactivate: "inactive",
	reactivate: "active",
	delete: "deleted",
};

const MAX_BULK_API_KEYS = 500;

const bulkAction = createRoute({
	method: "post",
	path: "/api/bulk",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						action: z.enum(bulkApiKeyActions),
						ids: z.array(z.string().min(1)).min(1).max(MAX_BULK_API_KEYS),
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
						action: z.enum(bulkApiKeyActions),
						succeeded: z.array(z.string()),
						skipped: z.array(z.string()).openapi({
							description: "Keys already in the requested state.",
						}),
						failed: z.array(
							z.object({
								id: z.string(),
								reason: z.enum(
									Object.keys(bulkApiKeyFailureMessages) as [
										BulkApiKeyFailureReason,
										...BulkApiKeyFailureReason[],
									],
								),
								message: z.string(),
							}),
						),
					}),
				},
			},
			description:
				"Per-key outcome of a bulk deactivate, reactivate, or delete.",
		},
	},
});

keysApi.openapi(bulkAction, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { action, ids } = c.req.valid("json");
	const uniqueIds = [...new Set(ids)];
	const targetStatus = bulkTargetStatus[action];
	const access = await loadMutableApiKeys(user.id, uniqueIds);
	const now = Date.now();

	const skipped: string[] = [];
	const failed: {
		id: string;
		reason: BulkApiKeyFailureReason;
		message: string;
	}[] = [];
	const fail = (id: string, reason: BulkApiKeyFailureReason) => {
		failed.push({ id, reason, message: bulkApiKeyFailureMessages[reason] });
	};

	let eligible: MutableApiKeyAccess[] = [];
	for (const id of uniqueIds) {
		const entry = access.get(id);
		if (
			!entry ||
			entry.apiKey.status === "deleted" ||
			entry.apiKey.keyType !== "user"
		) {
			fail(id, "not_found");
			continue;
		}
		if (isPlaygroundApiKey(entry.apiKey)) {
			fail(id, "playground");
			continue;
		}
		if (!entry.canMutate) {
			fail(id, "forbidden");
			continue;
		}
		if (entry.apiKey.status === targetStatus) {
			skipped.push(id);
			continue;
		}
		if (action === "reactivate") {
			if (entry.apiKey.expiresAt && entry.apiKey.expiresAt.getTime() <= now) {
				fail(id, "expired");
				continue;
			}
			if (!entry.organization || entry.organization.kind === "devpass") {
				fail(id, entry.organization ? "devpass" : "not_found");
				continue;
			}
			if (!isApiKeyLifetimeCompliant(entry.organization, entry.apiKey)) {
				fail(id, "lifetime_policy");
				continue;
			}
			if (
				!canReactivateApiKey(
					entry.organizationRole,
					entry.apiKey.deactivatedByRole,
				)
			) {
				fail(id, "admin_deactivated");
				continue;
			}
		}
		eligible.push(entry);
	}

	// Reactivate only up to each organization's active-key cap.
	if (action === "reactivate" && eligible.length) {
		const byOrganization = new Map<string, MutableApiKeyAccess[]>();
		for (const entry of eligible) {
			const entries = byOrganization.get(entry.organizationId) ?? [];
			entries.push(entry);
			byOrganization.set(entry.organizationId, entries);
		}

		const allowed: MutableApiKeyAccess[] = [];
		for (const [organizationId, entries] of byOrganization) {
			const organization = entries[0].organization!;
			const maxApiKeys = resolveApiKeyLimit(
				organization.id,
				organization.plan,
				organization.apiKeyLimit,
			);
			const remaining = Math.max(
				0,
				maxApiKeys - (await countOrgActiveApiKeys(organizationId)),
			);
			allowed.push(...entries.slice(0, remaining));
			const overflow = entries.slice(remaining);
			for (const entry of overflow) {
				fail(entry.apiKey.id, "limit_reached");
			}
			if (overflow.length) {
				await notifyOrgLimit(organizationId, {
					limit: "api_keys",
					projectId: overflow[0].apiKey.projectId,
					maxApiKeys,
				});
			}
		}
		eligible = allowed;
	}

	if (eligible.length) {
		// Write through the cached client so onMutate busts the gateway's cached
		// token lookups; otherwise the change only applies once the cache expires.
		// The caller's role, and so the recorded deactivation and reactivation
		// guard, can differ per organization: write one batch per role.
		const byActorRole = new Map<
			ApiKeyDeactivatorRole | null,
			MutableApiKeyAccess[]
		>();
		for (const entry of eligible) {
			const actor = apiKeyDeactivatorRole(entry.organizationRole);
			byActorRole.set(actor, [...(byActorRole.get(actor) ?? []), entry]);
		}
		const updatedIds = new Set<string>();
		for (const [actor, entries] of byActorRole) {
			const rows = await cdb
				.update(tables.apiKey)
				.set({
					status: targetStatus,
					...(targetStatus === "deleted"
						? {}
						: {
								deactivatedByRole:
									targetStatus === "inactive"
										? apiKeyDeactivationRoleValue(actor)
										: null,
							}),
				})
				.where(
					and(
						inArray(
							tables.apiKey.id,
							entries.map((entry) => entry.apiKey.id),
						),
						ne(tables.apiKey.status, "deleted"),
						action === "reactivate"
							? apiKeyReactivationRoleGuard(actor)
							: undefined,
					),
				)
				.returning({ id: tables.apiKey.id });
			for (const row of rows) {
				updatedIds.add(row.id);
			}
		}
		for (const { apiKey } of eligible) {
			if (!updatedIds.has(apiKey.id)) {
				fail(apiKey.id, "not_found");
			}
		}
		eligible = eligible.filter(({ apiKey }) => updatedIds.has(apiKey.id));
		if (targetStatus !== "active") {
			await deleteBatchCredentialsForApiKeys(
				eligible.map((entry) => entry.apiKey.id),
			);
		}

		await Promise.all(
			eligible.map(({ apiKey, organizationId }) =>
				logAuditEvent({
					organizationId,
					userId: user.id,
					action:
						action === "delete" ? "api_key.delete" : "api_key.update_status",
					resourceType: "api_key",
					resourceId: apiKey.id,
					metadata: {
						resourceName: apiKey.description,
						bulk: true,
						...(action !== "delete" && {
							changes: {
								status: { old: apiKey.status, new: targetStatus },
							},
						}),
					},
				}),
			),
		);
	}

	return c.json({
		action,
		succeeded: eligible.map((entry) => entry.apiKey.id),
		skipped,
		failed,
	});
});

// Soft-delete an API key
const deleteKey = createRoute({
	method: "delete",
	path: "/api/{id}",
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
			description: "API key deleted successfully.",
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
			description: "API key not found.",
		},
	},
});

const listComplianceApiKeys = createRoute({
	method: "get",
	path: "/api/compliance",
	request: { query: z.object({ organizationId: z.string().trim().min(1) }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						apiKeys: z.array(
							z.object({
								id: z.string(),
								name: z.string(),
								projectId: z.string(),
								projectName: z.string(),
								providerCompliancePolicy: providerCompliancePolicySchema,
							}),
						),
					}),
				},
			},
			description:
				"Active API keys with explicit compliance policies across organization projects. Owners and admins only; contains no credentials.",
		},
	},
});

keysApi.openapi(listComplianceApiKeys, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { organizationId } = c.req.valid("query");
	const membership = await db.query.userOrganization.findFirst({
		where: { userId: { eq: user.id }, organizationId: { eq: organizationId } },
		with: { organization: { columns: { status: true } } },
	});
	if (
		!membership?.organization ||
		membership.organization.status === "deleted" ||
		!isOrganizationAdmin(membership.role)
	) {
		throw new HTTPException(403, {
			message:
				"Only organization owners and admins can list organization compliance API keys",
		});
	}
	const projects = await db.query.project.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { ne: "deleted" },
		},
		columns: { id: true, name: true },
	});
	if (!projects.length) {
		return c.json({ apiKeys: [] });
	}
	const projectNames = new Map(
		projects.map((project) => [project.id, project.name]),
	);
	const keys = await db.query.apiKey.findMany({
		where: {
			projectId: { in: projects.map((project) => project.id) },
			status: { eq: "active" },
			keyType: { eq: "user" },
			kind: { ne: "playground" },
			providerCompliancePolicy: { isNotNull: true },
			OR: [{ expiresAt: { isNull: true } }, { expiresAt: { gt: new Date() } }],
		},
		columns: {
			id: true,
			description: true,
			projectId: true,
			providerCompliancePolicy: true,
		},
		orderBy: { createdAt: "desc" },
	});
	return c.json({
		apiKeys: keys.flatMap((key) =>
			key.providerCompliancePolicy === null
				? []
				: [
						{
							id: key.id,
							name: key.description,
							projectId: key.projectId,
							projectName: projectNames.get(key.projectId)!,
							providerCompliancePolicy: key.providerCompliancePolicy,
						},
					],
		),
	});
});

keysApi.openapi(deleteKey, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const access = (await loadMutableApiKeys(user.id, [id])).get(id);
	if (!access) {
		throw new HTTPException(404, {
			message: "API key not found",
		});
	}
	const { apiKey, organizationId: projectOrgId } = access;

	// Prevent deletion of the auto-generated playground key
	if (isPlaygroundApiKey(apiKey)) {
		throw new HTTPException(403, {
			message:
				"Cannot delete the playground API key. This key is required for the playground to function.",
		});
	}

	// Developers can only delete their own API keys
	// Owners and admins can delete any API key
	if (!access.canMutate) {
		throw new HTTPException(403, {
			message: "You don't have permission to delete this API key",
		});
	}

	// Delete through the cached client so onMutate busts the gateway's cached
	// token lookups; otherwise the deleted key keeps authenticating until the
	// cache expires.
	await cdb
		.update(tables.apiKey)
		.set({
			status: "deleted",
		})
		.where(eq(tables.apiKey.id, id));
	await deleteBatchCredentialsForApiKeys([id]);

	await logAuditEvent({
		organizationId: projectOrgId,
		userId: user.id,
		action: "api_key.delete",
		resourceType: "api_key",
		resourceId: id,
		metadata: {
			resourceName: apiKey.description,
		},
	});

	return c.json({
		message: "API key deleted successfully",
	});
});

// Update API key status
const updateStatus = createRoute({
	method: "patch",
	path: "/api/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateApiKeyStatusSchema,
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
						apiKey: apiKeySchema
							.omit({ token: true })
							.extend({
								maskedToken: z.string(),
							})
							.openapi({}),
					}),
				},
			},
			description: "API key status updated successfully.",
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
			description: "API key not found.",
		},
	},
});

keysApi.openapi(updateStatus, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const {
		status,
		expiresAt: expiresAtInput,
		description: descriptionInput,
		providerCompliancePolicy,
	} = c.req.valid("json");

	const access = (await loadMutableApiKeys(user.id, [id])).get(id);
	if (!access) {
		throw new HTTPException(404, {
			message: "API key not found",
		});
	}
	const { apiKey, organization, organizationId: projectOrgId } = access;

	if (
		status === undefined &&
		expiresAtInput === undefined &&
		descriptionInput === undefined &&
		providerCompliancePolicy === undefined
	) {
		throw new HTTPException(400, {
			message: "No changes provided",
		});
	}

	assertApiKeyIsUserManaged(apiKey);

	// Reactivating a DevPass key would add a second active key.
	if (status === "active" && apiKey.status !== "active" && organization) {
		assertOrgAllowsManualApiKeys(organization);
	}

	// Developers can only modify their own API keys
	// Owners and admins can modify any API key
	if (!access.canMutate) {
		throw new HTTPException(403, {
			message: "You don't have permission to modify this API key",
		});
	}

	// An admin deactivation sticks: only that role or higher can undo it.
	const actorDeactivatorRole = apiKeyDeactivatorRole(access.organizationRole);
	const reactivating = status === "active" && apiKey.status !== "active";
	if (
		reactivating &&
		!canReactivateApiKey(access.organizationRole, apiKey.deactivatedByRole)
	) {
		throw new HTTPException(403, {
			message: adminDeactivatedMessage(apiKey.deactivatedByRole),
		});
	}

	if (
		status === "active" &&
		apiKey.status !== "active" &&
		apiKey.keyType === "user" &&
		organization
	) {
		const maxApiKeys = resolveApiKeyLimit(
			organization.id,
			organization.plan,
			organization.apiKeyLimit,
		);
		if ((await countOrgActiveApiKeys(projectOrgId)) >= maxApiKeys) {
			await notifyOrgLimit(projectOrgId, {
				limit: "api_keys",
				projectId: apiKey.projectId,
				maxApiKeys,
			});
			throw apiKeyLimitReachedError(maxApiKeys);
		}
	}

	assertCanManageCompliancePolicy(
		providerCompliancePolicy,
		access.organizationRole,
	);
	assertEnterpriseForCompliancePolicy(providerCompliancePolicy, organization);
	assertApiKeyComplianceWritesEnabled(providerCompliancePolicy);

	// Resolve the effective TTL: an explicit value (or null) overrides, otherwise
	// keep whatever expiry the key already had.
	const expiresAtProvided = expiresAtInput !== undefined;
	const nextExpiresAt = expiresAtProvided
		? expiresAtInput === null
			? null
			: new Date(expiresAtInput)
		: (apiKey.expiresAt ?? null);

	if (expiresAtProvided) {
		assertApiKeyExpiryChangeAllowed(organization, nextExpiresAt);
	}

	// Reactivating a key requires its TTL (if any) to point to a future date,
	// so an expired key can only come back online with a fresh expiry, and one
	// within the organization's maximum key lifetime.
	if (status === "active") {
		assertApiKeyReactivationAllowed(
			apiKey.status === "active" ? null : organization,
			nextExpiresAt,
		);
	}

	// Update the API key status
	// Update through the cached client so its onMutate invalidates the gateway's
	// cached token lookups (Drizzle cache + SWR mirror) for the api_key table.
	// Otherwise a deactivated key keeps authenticating (and a reactivated one
	// stays rejected) until the cache expires, so the change is not instant.
	const [updatedApiKey] = await cdb
		.update(tables.apiKey)
		.set({
			...(status !== undefined ? { status } : {}),
			...(status === "active" ? { deactivatedByRole: null } : {}),
			...(status === "inactive"
				? {
						deactivatedByRole:
							apiKeyDeactivationRoleValue(actorDeactivatorRole),
					}
				: {}),
			...(expiresAtProvided ? { expiresAt: nextExpiresAt } : {}),
			...(descriptionInput !== undefined
				? { description: descriptionInput }
				: {}),
			...(providerCompliancePolicy !== undefined
				? { providerCompliancePolicy }
				: {}),
		})
		.where(
			and(
				eq(tables.apiKey.id, id),
				ne(tables.apiKey.status, "deleted"),
				status === "active"
					? apiKeyActivationGuard(apiKey, !expiresAtProvided)
					: undefined,
				reactivating
					? apiKeyReactivationRoleGuard(actorDeactivatorRole)
					: undefined,
			),
		)
		.returning();
	if (!updatedApiKey) {
		throw await apiKeyChangedOrMissingError(id);
	}
	if (status !== undefined && status !== "active") {
		await deleteBatchCredentialsForApiKeys([id]);
	}

	const statusChanged = status !== undefined && apiKey.status !== status;
	const expiryChanged =
		expiresAtProvided &&
		(apiKey.expiresAt?.getTime() ?? null) !==
			(nextExpiresAt?.getTime() ?? null);
	const descriptionChanged =
		descriptionInput !== undefined && apiKey.description !== descriptionInput;

	const compliancePolicyChanged =
		providerCompliancePolicy !== undefined &&
		JSON.stringify(apiKey.providerCompliancePolicy) !==
			JSON.stringify(providerCompliancePolicy);

	if (
		statusChanged ||
		expiryChanged ||
		descriptionChanged ||
		compliancePolicyChanged
	) {
		const changes: Record<string, { old: unknown; new: unknown }> = {};
		if (statusChanged) {
			changes.status = { old: apiKey.status, new: status };
		}
		if (expiryChanged) {
			changes.expiresAt = {
				old: apiKey.expiresAt?.toISOString() ?? null,
				new: nextExpiresAt?.toISOString() ?? null,
			};
		}
		if (compliancePolicyChanged) {
			changes.providerCompliancePolicy = {
				old: apiKey.providerCompliancePolicy,
				new: providerCompliancePolicy,
			};
		}
		if (descriptionChanged) {
			changes.description = {
				old: apiKey.description,
				new: descriptionInput,
			};
		}

		await logAuditEvent({
			organizationId: projectOrgId,
			userId: user.id,
			action: "api_key.update_status",
			resourceType: "api_key",
			resourceId: id,
			metadata: {
				resourceName: apiKey.description,
				changes,
			},
		});
	}

	return c.json({
		message:
			status !== undefined
				? `API key status updated to ${status}`
				: "API key updated",
		apiKey: {
			...serializeApiKey(updatedApiKey),
			maskedToken: readApiKeyMask(updatedApiKey),
		},
	});
});

// Roll (regenerate the secret of) an API key while keeping its metadata and stats
const roll = createRoute({
	method: "post",
	path: "/api/{id}/roll",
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
						apiKey: apiKeySchema
							.omit({ token: true })
							.extend({
								token: z.string(),
							})
							.openapi({}),
					}),
				},
			},
			description: "API key secret regenerated successfully.",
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
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description:
				"Only the key's creator or an organization owner or admin can roll it.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "API key not found.",
		},
	},
});

keysApi.openapi(roll, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const access = (await loadMutableApiKeys(user.id, [id])).get(id);
	if (!access) {
		throw new HTTPException(404, {
			message: "API key not found",
		});
	}
	const { apiKey, organizationId: projectOrgId } = access;

	assertApiKeyIsUserManaged(apiKey);

	// Only developer keys are rolled here; platform/embeddable keys use a
	// different token format and lifecycle.
	if (apiKey.keyType !== "user") {
		throw new HTTPException(400, {
			message: "Only developer API keys can be rolled.",
		});
	}

	// The new secret authenticates as the key's creator, under that member's
	// IAM rules and budget, so only the creator or an organization owner/admin
	// may receive it. Project admins manage other keys without holding them.
	if (
		apiKey.createdBy !== user.id &&
		!isOrganizationAdmin(access.organizationRole)
	) {
		throw new HTTPException(403, {
			message: "Only the key's creator or an organization admin can roll it",
		});
	}

	const { apiKey: updatedApiKey, token } = await rollApiKey(
		apiKey,
		projectOrgId,
		user.id,
	);

	return c.json({
		message: "API key secret regenerated successfully.",
		apiKey: {
			...serializeApiKey(updatedApiKey),
			token,
		},
	});
});

// Update API key usage limit
const updateUsageLimit = createRoute({
	method: "patch",
	path: "/api/limit/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateApiKeyUsageLimitSchema,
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
						apiKey: apiKeySchema
							.omit({ token: true })
							.extend({
								maskedToken: z.string(),
							})
							.openapi({}),
					}),
				},
			},
			description: "API key usage limit updated successfully.",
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
			description: "API key not found.",
		},
	},
});

keysApi.openapi(updateUsageLimit, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const limitUpdate = c.req.valid("json");

	const access = (await loadMutableApiKeys(user.id, [id])).get(id);
	if (!access) {
		throw new HTTPException(404, {
			message: "API key not found",
		});
	}
	const { apiKey, organizationId: projectOrgId } = access;

	assertApiKeyIsUserManaged(apiKey);

	// Developers can only modify their own API keys
	// Owners and admins can modify any API key
	if (!access.canMutate) {
		throw new HTTPException(403, {
			message: "You don't have permission to modify this API key",
		});
	}

	const nextLimitConfig = mergeApiKeyLimitConfig(apiKey, limitUpdate);
	parseApiKeyPeriodConfig(nextLimitConfig);

	// The key's limits must stay at or below the key owner's effective member
	// budget (their own caps, or the org-wide default developer caps).
	const [ownerMembership, ownerOrg] = await Promise.all([
		db.query.userOrganization.findFirst({
			where: {
				userId: { eq: apiKey.createdBy },
				organizationId: { eq: projectOrgId },
			},
			columns: {
				role: true,
				maxApiKeys: true,
				usageLimit: true,
				periodUsageLimit: true,
				periodUsageDurationValue: true,
				periodUsageDurationUnit: true,
			},
			with: {
				team: {
					columns: {
						maxApiKeys: true,
						usageLimit: true,
						periodUsageLimit: true,
						periodUsageDurationValue: true,
						periodUsageDurationUnit: true,
					},
				},
			},
		}),
		db.query.organization.findFirst({
			where: { id: { eq: projectOrgId } },
			columns: {
				defaultDeveloperMaxApiKeys: true,
				defaultDeveloperUsageLimit: true,
				defaultDeveloperPeriodUsageLimit: true,
				defaultDeveloperPeriodUsageDurationValue: true,
				defaultDeveloperPeriodUsageDurationUnit: true,
			},
		}),
	]);
	if (ownerOrg) {
		assertApiKeyLimitsWithinMemberBudget(
			ownerMembership,
			ownerOrg,
			nextLimitConfig,
			apiKey.createdBy === user.id ? "self" : "other",
		);
	}

	const periodConfigChanged = hasPeriodConfigChanged(apiKey, nextLimitConfig);

	// Update the API key usage limit through the cached client so onMutate busts
	// the gateway's cached token lookup and the new limits take effect instantly.
	const [updatedApiKey] = await cdb
		.update(tables.apiKey)
		.set({
			usageLimit: nextLimitConfig.usageLimit,
			periodUsageLimit: nextLimitConfig.periodUsageLimit,
			periodUsageDurationValue: nextLimitConfig.periodUsageDurationValue,
			periodUsageDurationUnit: nextLimitConfig.periodUsageDurationUnit,
			...(periodConfigChanged && {
				currentPeriodUsage: "0",
				currentPeriodStartedAt: null,
			}),
		})
		.where(eq(tables.apiKey.id, id))
		.returning();

	if (apiKey.usageLimit !== nextLimitConfig.usageLimit || periodConfigChanged) {
		await logAuditEvent({
			organizationId: projectOrgId,
			userId: user.id,
			action: "api_key.update_limit",
			resourceType: "api_key",
			resourceId: id,
			metadata: {
				resourceName: apiKey.description,
				changes: buildApiKeyLimitAuditChanges(apiKey, nextLimitConfig),
			},
		});
	}

	return c.json({
		message: "API key limits updated successfully.",
		apiKey: {
			...serializeApiKey(updatedApiKey),
			maskedToken: readApiKeyMask(updatedApiKey),
		},
	});
});

// Create IAM rule for API key
const createIamRule = createRoute({
	method: "post",
	path: "/api/{id}/iam",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createIamRuleSchema,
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
						rule: iamRuleSchema,
					}),
				},
			},
			description: "IAM rule created successfully.",
		},
	},
});

keysApi.openapi(createIamRule, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const ruleData = c.req.valid("json");

	validateIamRuleInput(ruleData);

	const access = (await loadMutableApiKeys(user.id, [id])).get(id);
	if (!access) {
		throw new HTTPException(404, {
			message: "API key not found",
		});
	}
	const { apiKey, organization, organizationId: projectOrgId } = access;

	assertApiKeyIsUserManaged(apiKey);

	// Developers can only manage IAM rules for their own API keys
	// Owners and admins can manage IAM rules for any API key
	if (!access.canMutate) {
		throw new HTTPException(403, {
			message: "You don't have permission to manage IAM rules for this API key",
		});
	}

	assertEnterpriseForIpCidrRule(ruleData.ruleType, organization);

	// Create the IAM rule
	const [rule] = await cdb
		.insert(tables.apiKeyIamRule)
		.values({
			apiKeyId: id,
			...ruleData,
		})
		.returning();

	await logAuditEvent({
		organizationId: projectOrgId,
		userId: user.id,
		action: "api_key.iam_rule.create",
		resourceType: "iam_rule",
		resourceId: rule.id,
		metadata: {
			apiKeyId: id,
			ruleType: ruleData.ruleType,
			ruleValue: ruleData.ruleValue,
		},
	});

	return c.json({
		message: "IAM rule created successfully",
		rule,
	});
});

// List IAM rules for an API key
const listIamRules = createRoute({
	method: "get",
	path: "/api/{id}/iam",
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
						rules: z.array(iamRuleSchema),
					}),
				},
			},
			description: "List of IAM rules for the API key.",
		},
	},
});

keysApi.openapi(listIamRules, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const projectIds = await getUserProjectIds(user.id);

	const apiKey = await db.query.apiKey.findFirst({
		where: {
			id: {
				eq: id,
			},
			projectId: {
				in: projectIds,
			},
		},
		with: {
			project: true,
		},
	});

	if (!apiKey) {
		throw new HTTPException(404, {
			message: "API key not found",
		});
	}

	if (!apiKey.project) {
		throw new HTTPException(404, {
			message: "Project not found for API key",
		});
	}

	// Get all IAM rules for this API key
	const rules = await db.query.apiKeyIamRule.findMany({
		where: {
			apiKeyId: {
				eq: id,
			},
		},
	});

	return c.json({ rules });
});

// Update IAM rule
const updateIamRule = createRoute({
	method: "patch",
	path: "/api/{id}/iam/{ruleId}",
	request: {
		params: z.object({
			id: z.string(),
			ruleId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createIamRuleSchema.partial(),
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
						rule: iamRuleSchema,
					}),
				},
			},
			description: "IAM rule updated successfully.",
		},
	},
});

keysApi.openapi(updateIamRule, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id, ruleId } = c.req.param();
	const updateData = c.req.valid("json");

	// We may not yet know the existing ruleType for partial updates; the
	// validator pulls it from the patch and runs only when both fields are
	// present. For pure ruleValue changes we re-validate after loading the
	// existing rule below.
	validateIamRuleInput(updateData);

	const access = (await loadMutableApiKeys(user.id, [id])).get(id);
	if (!access) {
		throw new HTTPException(404, {
			message: "API key not found",
		});
	}
	const { apiKey, organization, organizationId: projectOrgId } = access;

	assertApiKeyIsUserManaged(apiKey);

	// Developers can only manage IAM rules for their own API keys
	// Owners and admins can manage IAM rules for any API key
	if (!access.canMutate) {
		throw new HTTPException(403, {
			message: "You don't have permission to manage IAM rules for this API key",
		});
	}

	// Get the existing rule to track changes; the apiKeyId predicate is the
	// tenant boundary — without it any authenticated user could target another
	// organization's rule via {ruleId} (GHSA-pjj8-5gpw-f42r).
	const existingRule = await db.query.apiKeyIamRule.findFirst({
		where: {
			id: {
				eq: ruleId,
			},
			apiKeyId: {
				eq: id,
			},
		},
	});

	if (!existingRule) {
		throw new HTTPException(404, {
			message: "IAM rule not found",
		});
	}

	// Re-validate using the effective ruleType + ruleValue after merging
	// with the existing rule, so partial updates can't bypass CIDR checks.
	if (updateData.ruleType || updateData.ruleValue) {
		validateIamRuleInput({
			ruleType: updateData.ruleType ?? existingRule.ruleType,
			ruleValue: updateData.ruleValue ?? existingRule.ruleValue,
		});
	}

	const effectiveRuleType = updateData.ruleType ?? existingRule.ruleType;
	assertEnterpriseForIpCidrRule(effectiveRuleType, organization);

	// An empty PATCH body is a valid no-op; drizzle throws "No values to set"
	// on an empty update, so skip the query and return the rule unchanged.
	let updatedRule = existingRule;
	if (Object.keys(updateData).length > 0) {
		[updatedRule] = await cdb
			.update(tables.apiKeyIamRule)
			.set(updateData)
			.where(
				and(
					eq(tables.apiKeyIamRule.id, ruleId),
					eq(tables.apiKeyIamRule.apiKeyId, id),
				),
			)
			.returning();
	}

	if (!updatedRule) {
		throw new HTTPException(404, {
			message: "IAM rule not found",
		});
	}

	await logAuditEvent({
		organizationId: projectOrgId,
		userId: user.id,
		action: "api_key.iam_rule.update",
		resourceType: "iam_rule",
		resourceId: ruleId,
		metadata: {
			apiKeyId: id,
			changes: {
				...(updateData.ruleType !== undefined &&
				existingRule.ruleType !== updateData.ruleType
					? {
							ruleType: {
								old: existingRule.ruleType,
								new: updateData.ruleType,
							},
						}
					: {}),
				...(updateData.ruleValue !== undefined &&
				JSON.stringify(existingRule.ruleValue) !==
					JSON.stringify(updateData.ruleValue)
					? {
							ruleValue: {
								old: existingRule.ruleValue,
								new: updateData.ruleValue,
							},
						}
					: {}),
				...(updateData.status !== undefined &&
				existingRule.status !== updateData.status
					? { status: { old: existingRule.status, new: updateData.status } }
					: {}),
			},
		},
	});

	return c.json({
		message: "IAM rule updated successfully",
		rule: updatedRule,
	});
});

// Delete IAM rule
const deleteIamRule = createRoute({
	method: "delete",
	path: "/api/{id}/iam/{ruleId}",
	request: {
		params: z.object({
			id: z.string(),
			ruleId: z.string(),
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
			description: "IAM rule deleted successfully.",
		},
	},
});

keysApi.openapi(deleteIamRule, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id, ruleId } = c.req.param();

	const access = (await loadMutableApiKeys(user.id, [id])).get(id);
	if (!access) {
		throw new HTTPException(404, {
			message: "API key not found",
		});
	}
	const { apiKey, organizationId: projectOrgId } = access;

	assertApiKeyIsUserManaged(apiKey);

	// Developers can only manage IAM rules for their own API keys
	// Owners and admins can manage IAM rules for any API key
	if (!access.canMutate) {
		throw new HTTPException(403, {
			message: "You don't have permission to manage IAM rules for this API key",
		});
	}

	// Delete the IAM rule; the apiKeyId predicate is the tenant boundary —
	// without it any authenticated user could delete another organization's
	// rule via {ruleId} (GHSA-pjj8-5gpw-f42r).
	const result = await cdb
		.delete(tables.apiKeyIamRule)
		.where(
			and(
				eq(tables.apiKeyIamRule.id, ruleId),
				eq(tables.apiKeyIamRule.apiKeyId, id),
			),
		)
		.returning();

	if (!result.length) {
		throw new HTTPException(404, {
			message: "IAM rule not found",
		});
	}

	await logAuditEvent({
		organizationId: projectOrgId,
		userId: user.id,
		action: "api_key.iam_rule.delete",
		resourceType: "iam_rule",
		resourceId: ruleId,
		metadata: {
			apiKeyId: id,
			ruleType: result[0].ruleType,
		},
	});

	return c.json({
		message: "IAM rule deleted successfully",
	});
});

export default keysApi;
