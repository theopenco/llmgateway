import { OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	hasProjectBudgetUpdate,
	logProjectBudgetUpdate,
	projectBudgetConflictMessage,
	projectBudgetResponseFields,
	projectBudgetUnchanged,
	projectBudgetUpdateFields,
	resolveProjectBudgetUpdate,
	withProjectBudget,
} from "@/lib/project-budget.js";
import { resolveProjectLimit } from "@/lib/project-limit.js";
import { userHasProjectAccess } from "@/utils/authorization.js";
import { createRoute } from "@/utils/create-route.js";
import {
	providerCacheAutoTtlSchema,
	providerCacheControlModeSchema,
	resolveProviderCacheControlMode,
} from "@/utils/provider-cache-control.js";
import {
	smartRoutingConfigInputSchema,
	normalizeSmartRoutingConfig,
} from "@/utils/smart-routing.js";
import {
	isZeroDataRetentionEnabled,
	zdrCachingConflictMessage,
	zdrProviderCachingConflictMessage,
} from "@/utils/zdr-settings.js";

import { logAuditEvent } from "@llmgateway/audit";
import { and, cdb, db, eq, gte, tables } from "@llmgateway/db";
import { normalizeStatementDescriptorSuffix } from "@llmgateway/shared";
import {
	canManageProject,
	isOrganizationAdmin,
} from "@llmgateway/shared/organization-roles";
import { isSmartRoutingAvailable } from "@llmgateway/shared/smart-routing";
import { closeSharedSessions } from "@llmgateway/shared-sessions";

import type { ServerTypes } from "@/vars.js";
import type { ProviderCacheControlMode } from "@llmgateway/models";
import type { SmartRoutingConfig } from "@llmgateway/shared/smart-routing";

export const projects = new OpenAPIHono<ServerTypes>();

// Default billing mode for a newly created project. Members below admin/owner
// may only create projects in this mode (see createProjectForOrg).
const DEFAULT_PROJECT_MODE = "hybrid" as const;

// Define schema directly with Zod instead of using createSelectSchema
const projectSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	name: z.string(),
	organizationId: z.string(),
	cachingEnabled: z.boolean(),
	cacheDurationSeconds: z.number(),
	providerCacheControlMode: providerCacheControlModeSchema,
	providerCacheAutoTtl: providerCacheAutoTtlSchema,
	mode: z.enum(["api-keys", "credits", "hybrid"]),
	defaultRoutingStrategy: z.enum(["auto", "price", "throughput", "latency"]),
	status: z.enum(["active", "inactive", "deleted"]).nullable(),
	paymentsSdkEnabled: z.boolean(),
	endUserEnabled: z.boolean(),
	endUserMarkupPercent: z.string(),
	endUserTopUpBonusPercent: z.string(),
	allowedOrigins: z.array(z.string()).nullable(),
	endUserBrandName: z.string().nullable(),
	endUserSupportEmail: z.string().nullable(),
	endUserStatementDescriptorSuffix: z.string().nullable(),
	smartRoutingConfig: smartRoutingConfigInputSchema.nullable(),
	usageLimit: projectBudgetResponseFields.usageLimit,
	periodUsageLimit: projectBudgetResponseFields.periodUsageLimit,
	periodUsageDurationValue:
		projectBudgetResponseFields.periodUsageDurationValue,
	periodUsageDurationUnit: projectBudgetResponseFields.periodUsageDurationUnit,
});

// Single-project reads and updates also return the budget's current spend,
// null for members who cannot manage the project.
const projectWithBudgetSchema = projectSchema.extend({
	usage: projectBudgetResponseFields.usage.nullable(),
	currentPeriodUsage: projectBudgetResponseFields.currentPeriodUsage.nullable(),
	currentPeriodStartedAt: projectBudgetResponseFields.currentPeriodStartedAt,
});

const createProjectSchema = z.object({
	name: z.string().min(1).max(255),
	organizationId: z.string().min(1),
	cachingEnabled: z.boolean().optional(),
	cacheDurationSeconds: z.number().min(10).max(31536000).optional(),
	providerCacheControlMode: providerCacheControlModeSchema.optional(),
	providerCacheAutoTtl: providerCacheAutoTtlSchema.optional(),
	providerCacheControlEnabled: z.boolean().optional(),
	mode: z.enum(["api-keys", "credits", "hybrid"]).optional(),
});

const updateProjectSchema = z.object({
	name: z.string().min(1).max(255).optional(),
	cachingEnabled: z.boolean().optional(),
	cacheDurationSeconds: z.number().min(10).max(31536000).optional(), // Min 10 seconds, max 1 year
	providerCacheControlMode: providerCacheControlModeSchema.optional(),
	providerCacheAutoTtl: providerCacheAutoTtlSchema.optional(),
	providerCacheControlEnabled: z.boolean().optional(),
	mode: z.enum(["api-keys", "credits", "hybrid"]).optional(),
	defaultRoutingStrategy: z
		.enum(["auto", "price", "throughput", "latency"])
		.optional(),
	endUserEnabled: z.boolean().optional(),
	endUserMarkupPercent: z.number().min(0).max(100).optional(),
	endUserTopUpBonusPercent: z.number().min(0).max(1000).optional(),
	allowedOrigins: z.array(z.string().trim().min(1)).max(20).optional(),
	endUserBrandName: z.string().trim().min(1).max(64).nullable().optional(),
	endUserSupportEmail: z.string().trim().email().nullable().optional(),
	// Length is enforced by normalizeStatementDescriptorSuffix rather than zod:
	// what we persist has to be Stripe-safe no matter what arrives here.
	endUserStatementDescriptorSuffix: z
		.string()
		.trim()
		.max(64)
		.nullable()
		.optional(),
	// Null clears the override so the project inherits the organization default.
	smartRoutingConfig: smartRoutingConfigInputSchema.nullable().optional(),
	// Hard spend budget; organization owners and admins only.
	...projectBudgetUpdateFields,
});

function normalizeAllowedOrigins(origins: string[]) {
	const normalizedOrigins = new Set<string>();

	for (const origin of origins) {
		let url: URL;
		try {
			url = new URL(origin);
		} catch {
			throw new HTTPException(400, {
				message: `Invalid allowed origin: ${origin}`,
			});
		}

		if (url.protocol !== "https:" && url.protocol !== "http:") {
			throw new HTTPException(400, {
				message: "Allowed origins must use http or https.",
			});
		}

		normalizedOrigins.add(url.origin);
	}

	return Array.from(normalizedOrigins);
}

const getProject = createRoute({
	method: "get",
	path: "/{id}",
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
						project: projectWithBudgetSchema.openapi({}),
					}),
				},
			},
			description: "Project retrieved successfully.",
		},
	},
});

const updateProject = createRoute({
	method: "patch",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateProjectSchema,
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
						project: projectWithBudgetSchema.openapi({}),
					}),
				},
			},
			description: "Project settings updated successfully.",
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
			description: "Project not found.",
		},
	},
});

projects.openapi(getProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	if (!(await userHasProjectAccess(user.id, id))) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
		},
	});

	if (!project || project.status === "deleted") {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	// Project-wide spend is for members who manage the project; developers
	// only see their own usage.
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: user.id },
			organizationId: { eq: project.organizationId },
		},
		columns: { role: true },
	});
	if (!canManageProject(membership?.role)) {
		return c.json({
			project: {
				...project,
				usage: null,
				currentPeriodUsage: null,
				currentPeriodStartedAt: null,
			},
		});
	}

	return c.json({
		project: await withProjectBudget(project),
	});
});

projects.openapi(updateProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();
	const {
		name,
		cachingEnabled,
		cacheDurationSeconds,
		providerCacheAutoTtl,
		mode,
		defaultRoutingStrategy,
		endUserEnabled,
		endUserMarkupPercent,
		endUserTopUpBonusPercent,
		allowedOrigins,
		endUserBrandName,
		endUserSupportEmail,
		endUserStatementDescriptorSuffix,
		smartRoutingConfig,
		usageLimit,
		periodUsageLimit,
		periodUsageDurationValue,
		periodUsageDurationUnit,
	} = c.req.valid("json");
	const budgetInput = {
		usageLimit,
		periodUsageLimit,
		periodUsageDurationValue,
		periodUsageDurationUnit,
	};
	const providerCacheControlMode = resolveProviderCacheControlMode(
		c.req.valid("json"),
	);

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === "deleted") {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	// RBAC: project-scoped "developer" members can only touch projects granted to
	// them.
	if (!(await userHasProjectAccess(user.id, project.id))) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const isUpdatingEndUserSettings =
		endUserEnabled !== undefined ||
		endUserMarkupPercent !== undefined ||
		endUserTopUpBonusPercent !== undefined ||
		allowedOrigins !== undefined ||
		endUserBrandName !== undefined ||
		endUserSupportEmail !== undefined ||
		endUserStatementDescriptorSuffix !== undefined;
	const projectUserOrg = userOrgs.find(
		(userOrg) => userOrg.organizationId === project.organizationId,
	);
	const isProjectAdmin = canManageProject(projectUserOrg?.role);

	if (!isProjectAdmin) {
		throw new HTTPException(403, {
			message: "Only project admins can update project settings",
		});
	}

	// A project budget caps the organization's spend, so only organization
	// owners and admins may change it; project admins cannot lift their own cap.
	if (
		hasProjectBudgetUpdate(budgetInput) &&
		!isOrganizationAdmin(projectUserOrg?.role)
	) {
		throw new HTTPException(403, {
			message: "Only organization owners and admins can change project budgets",
		});
	}
	const budget = resolveProjectBudgetUpdate(project, budgetInput);

	// The top-up bonus is paid from organization credits outside the budget.
	if (
		endUserTopUpBonusPercent !== undefined &&
		new Decimal(endUserTopUpBonusPercent).gt(
			project.endUserTopUpBonusPercent,
		) &&
		!isOrganizationAdmin(projectUserOrg?.role)
	) {
		throw new HTTPException(403, {
			message:
				"Only organization owners and admins can fund end-user top-up bonuses",
		});
	}

	// The Payments SDK is a preview feature that must be opted into directly in
	// the database. Until then the dashboard only renders a preview, so reject
	// any attempt to enable end-user settings through the API.
	if (isUpdatingEndUserSettings && !project.paymentsSdkEnabled) {
		throw new HTTPException(403, {
			message:
				"The Payments SDK is currently in preview and opt-in only. Contact us to enable it for your project.",
		});
	}

	const updateData: Partial<typeof tables.project.$inferInsert> = {};
	let normalizedAllowedOrigins: string[] | undefined;
	let normalizedStatementDescriptorSuffix: string | null | undefined;

	if (name !== undefined) {
		updateData.name = name;
	}

	if (cachingEnabled !== undefined) {
		updateData.cachingEnabled = cachingEnabled;
	}

	if (cacheDurationSeconds !== undefined) {
		updateData.cacheDurationSeconds = cacheDurationSeconds;
	}

	if (providerCacheAutoTtl !== undefined) {
		updateData.providerCacheAutoTtl = providerCacheAutoTtl;
	}

	if (providerCacheControlMode !== undefined) {
		updateData.providerCacheControlMode = providerCacheControlMode;
	}

	if (mode !== undefined) {
		updateData.mode = mode;
	}

	if (defaultRoutingStrategy !== undefined) {
		// Personal coding-plan projects optimize for prompt caching, so only the
		// default weighted routing or the price strategy are allowed — mirror the
		// /dev-plans/settings restriction so the stored default never diverges
		// from what the gateway will actually honor.
		const projectOrg = projectUserOrg?.organization;
		if (
			projectOrg?.kind === "devpass" &&
			projectOrg.devPlan !== "none" &&
			defaultRoutingStrategy !== "auto" &&
			defaultRoutingStrategy !== "price"
		) {
			throw new HTTPException(400, {
				message:
					'Only the "auto" and "price" routing strategies are available on coding plans.',
			});
		}
		updateData.defaultRoutingStrategy = defaultRoutingStrategy;
	}

	if (endUserEnabled !== undefined) {
		updateData.endUserEnabled = endUserEnabled;
	}

	if (endUserMarkupPercent !== undefined) {
		updateData.endUserMarkupPercent = String(endUserMarkupPercent);
	}

	if (endUserTopUpBonusPercent !== undefined) {
		updateData.endUserTopUpBonusPercent = String(endUserTopUpBonusPercent);
	}

	if (allowedOrigins !== undefined) {
		normalizedAllowedOrigins = normalizeAllowedOrigins(allowedOrigins);
		updateData.allowedOrigins = normalizedAllowedOrigins;
	}

	if (endUserBrandName !== undefined) {
		updateData.endUserBrandName = endUserBrandName || null;
	}

	if (endUserSupportEmail !== undefined) {
		updateData.endUserSupportEmail = endUserSupportEmail || null;
	}

	if (endUserStatementDescriptorSuffix !== undefined) {
		normalizedStatementDescriptorSuffix = normalizeStatementDescriptorSuffix(
			endUserStatementDescriptorSuffix,
		);
		updateData.endUserStatementDescriptorSuffix =
			normalizedStatementDescriptorSuffix;
	}

	// Auto-routing overrides are an enterprise feature. Clearing the override
	// stays allowed without enterprise access so a downgraded org can drop a
	// leftover project override.
	let normalizedSmartRoutingConfig: SmartRoutingConfig | null | undefined;
	if (smartRoutingConfig !== undefined) {
		if (
			smartRoutingConfig !== null &&
			!isSmartRoutingAvailable(projectUserOrg?.organization?.kind)
		) {
			throw new HTTPException(403, {
				message: "Smart routing is not available for this organization",
			});
		}
		normalizedSmartRoutingConfig =
			normalizeSmartRoutingConfig(smartRoutingConfig);
		updateData.smartRoutingConfig = normalizedSmartRoutingConfig;
	}

	if (budget) {
		Object.assign(updateData, budget.next);
	}

	// An empty PATCH body is a valid no-op; drizzle throws "No values to set"
	// on an empty update, so skip the query and return the project unchanged.
	if (Object.keys(updateData).length === 0) {
		return c.json({
			message: "Project settings updated successfully",
			project: await withProjectBudget(project),
		});
	}

	// Roll through the cached client so its onMutate invalidates the gateway's
	// cached project lookups (Drizzle cache + SWR mirror) for the project table.
	// Otherwise settings like defaultRoutingStrategy/mode/caching would keep
	// using the previous value until the cache expires (up to the SWR TTL).
	const providerCachingChanged =
		providerCacheControlMode !== undefined &&
		providerCacheControlMode !== project.providerCacheControlMode;
	if (
		(cachingEnabled ||
			(providerCachingChanged && providerCacheControlMode !== "off")) &&
		isZeroDataRetentionEnabled(projectUserOrg?.organization)
	) {
		throw new HTTPException(400, {
			message: cachingEnabled
				? zdrCachingConflictMessage
				: zdrProviderCachingConflictMessage,
		});
	}

	// Recheck the bonus rule against the stored value, which an owner may have
	// lowered since the read above.
	const bonusCeiling =
		updateData.endUserTopUpBonusPercent !== undefined &&
		!isOrganizationAdmin(projectUserOrg?.role)
			? gte(
					tables.project.endUserTopUpBonusPercent,
					updateData.endUserTopUpBonusPercent,
				)
			: undefined;
	const [updatedProject] = await cdb
		.update(tables.project)
		.set(updateData)
		.where(
			and(
				budget ? projectBudgetUnchanged(project) : eq(tables.project.id, id),
				bonusCeiling,
			),
		)
		.returning();
	if (!updatedProject) {
		if (budget) {
			throw new HTTPException(409, { message: projectBudgetConflictMessage });
		}
		if (bonusCeiling) {
			throw new HTTPException(409, {
				message:
					"The top-up bonus was changed by another request. Reload and try again.",
			});
		}
		throw new HTTPException(404, { message: "Project not found" });
	}

	// Build changes metadata for audit log
	const changes: Record<string, { old: unknown; new: unknown }> = {};
	if (name !== undefined && name !== project.name) {
		changes.name = { old: project.name, new: name };
	}
	if (
		cachingEnabled !== undefined &&
		cachingEnabled !== project.cachingEnabled
	) {
		changes.cachingEnabled = {
			old: project.cachingEnabled,
			new: cachingEnabled,
		};
	}
	if (
		cacheDurationSeconds !== undefined &&
		cacheDurationSeconds !== project.cacheDurationSeconds
	) {
		changes.cacheDurationSeconds = {
			old: project.cacheDurationSeconds,
			new: cacheDurationSeconds,
		};
	}
	if (
		providerCacheAutoTtl !== undefined &&
		providerCacheAutoTtl !== project.providerCacheAutoTtl
	) {
		changes.providerCacheAutoTtl = {
			old: project.providerCacheAutoTtl,
			new: providerCacheAutoTtl,
		};
	}

	if (
		providerCacheControlMode !== undefined &&
		providerCacheControlMode !== project.providerCacheControlMode
	) {
		changes.providerCacheControlMode = {
			old: project.providerCacheControlMode,
			new: providerCacheControlMode,
		};
	}
	if (mode !== undefined && mode !== project.mode) {
		changes.mode = { old: project.mode, new: mode };
	}
	if (
		defaultRoutingStrategy !== undefined &&
		defaultRoutingStrategy !== project.defaultRoutingStrategy
	) {
		changes.defaultRoutingStrategy = {
			old: project.defaultRoutingStrategy,
			new: defaultRoutingStrategy,
		};
	}
	if (
		endUserEnabled !== undefined &&
		endUserEnabled !== project.endUserEnabled
	) {
		changes.endUserEnabled = {
			old: project.endUserEnabled,
			new: endUserEnabled,
		};
	}
	if (
		endUserMarkupPercent !== undefined &&
		String(endUserMarkupPercent) !== project.endUserMarkupPercent
	) {
		changes.endUserMarkupPercent = {
			old: project.endUserMarkupPercent,
			new: String(endUserMarkupPercent),
		};
	}
	if (
		endUserTopUpBonusPercent !== undefined &&
		String(endUserTopUpBonusPercent) !== project.endUserTopUpBonusPercent
	) {
		changes.endUserTopUpBonusPercent = {
			old: project.endUserTopUpBonusPercent,
			new: String(endUserTopUpBonusPercent),
		};
	}
	if (
		normalizedSmartRoutingConfig !== undefined &&
		JSON.stringify(project.smartRoutingConfig ?? null) !==
			JSON.stringify(normalizedSmartRoutingConfig)
	) {
		changes.smartRoutingConfig = {
			old: project.smartRoutingConfig,
			new: normalizedSmartRoutingConfig,
		};
	}
	if (normalizedAllowedOrigins !== undefined) {
		const previousAllowedOrigins = project.allowedOrigins ?? [];
		if (
			JSON.stringify(normalizedAllowedOrigins) !==
			JSON.stringify(previousAllowedOrigins)
		) {
			changes.allowedOrigins = {
				old: previousAllowedOrigins,
				new: normalizedAllowedOrigins,
			};
		}
	}
	if (
		endUserBrandName !== undefined &&
		(endUserBrandName || null) !== project.endUserBrandName
	) {
		changes.endUserBrandName = {
			old: project.endUserBrandName,
			new: endUserBrandName || null,
		};
	}
	if (
		endUserSupportEmail !== undefined &&
		(endUserSupportEmail || null) !== project.endUserSupportEmail
	) {
		changes.endUserSupportEmail = {
			old: project.endUserSupportEmail,
			new: endUserSupportEmail || null,
		};
	}
	if (
		normalizedStatementDescriptorSuffix !== undefined &&
		normalizedStatementDescriptorSuffix !==
			project.endUserStatementDescriptorSuffix
	) {
		changes.endUserStatementDescriptorSuffix = {
			old: project.endUserStatementDescriptorSuffix,
			new: normalizedStatementDescriptorSuffix,
		};
	}

	if (Object.keys(changes).length > 0) {
		await logAuditEvent({
			organizationId: project.organizationId,
			userId: user.id,
			action: "project.update",
			resourceType: "project",
			resourceId: id,
			metadata: { changes, resourceName: project.name },
		});
	}
	if (budget) {
		await logProjectBudgetUpdate(project, budget.changes, user.id);
	}

	return c.json({
		message: "Project settings updated successfully",
		project: await withProjectBudget(updatedProject),
	});
});

const createProject = createRoute({
	method: "post",
	path: "/",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createProjectSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						project: projectSchema.openapi({}),
					}),
				},
			},
			description: "Project created successfully.",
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
			description: "You do not have access to this organization.",
		},
	},
});

export interface CreateProjectInput {
	name: string;
	cachingEnabled?: boolean;
	cacheDurationSeconds?: number;
	providerCacheControlMode?: ProviderCacheControlMode;
	providerCacheAutoTtl?: "5m" | "1h";
	providerCacheControlEnabled?: boolean;
	mode?: "api-keys" | "credits" | "hybrid";
}

export async function createProjectForOrg(
	organizationId: string,
	userId: string,
	input: CreateProjectInput,
	options: { skipAccessCheck?: boolean } = {},
) {
	const {
		name,
		cachingEnabled = false,
		cacheDurationSeconds = 60,
		providerCacheAutoTtl = "5m",
		mode = DEFAULT_PROJECT_MODE,
	} = input;
	const providerCacheControlMode =
		resolveProviderCacheControlMode(input) ?? "auto";
	const providerCachingExplicitlyEnabled =
		(input.providerCacheControlMode !== undefined ||
			input.providerCacheControlEnabled !== undefined) &&
		providerCacheControlMode !== "off";

	if (!options.skipAccessCheck) {
		const userOrganization = await db.query.userOrganization.findFirst({
			where: {
				userId: { eq: userId },
				organizationId: { eq: organizationId },
			},
			with: { organization: true },
		});

		if (
			!userOrganization ||
			userOrganization.organization?.status === "deleted"
		) {
			throw new HTTPException(403, {
				message: "You do not have access to this organization",
			});
		}

		// Project management is admin-only; project-scoped "developer" members
		// cannot create projects.
		const isAdminOrOwner =
			userOrganization.role === "owner" || userOrganization.role === "admin";
		if (!isAdminOrOwner) {
			throw new HTTPException(403, {
				message: "Only organization owners and admins can create projects",
			});
		}
	}

	const organizationRow = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
	});

	if (!organizationRow || organizationRow.status === "deleted") {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const existingProjects = await db.query.project.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { ne: "deleted" },
		},
	});

	const projectLimit = resolveProjectLimit(
		organizationRow.id,
		organizationRow.plan,
		organizationRow.projectLimit,
	);

	if (existingProjects.length >= projectLimit) {
		throw new HTTPException(403, {
			message: `You have reached the limit of ${projectLimit} projects. Contact us at contact@llmgateway.io to unlock more.`,
		});
	}

	if (
		(cachingEnabled || providerCachingExplicitlyEnabled) &&
		isZeroDataRetentionEnabled(organizationRow)
	) {
		throw new HTTPException(400, {
			message: cachingEnabled
				? zdrCachingConflictMessage
				: zdrProviderCachingConflictMessage,
		});
	}

	const [newProject] = await db
		.insert(tables.project)
		.values({
			name,
			organizationId,
			cachingEnabled,
			cacheDurationSeconds,
			providerCacheAutoTtl,
			providerCacheControlMode,
			mode,
		})
		.returning();

	await logAuditEvent({
		organizationId,
		userId,
		action: "project.create",
		resourceType: "project",
		resourceId: newProject.id,
		metadata: { resourceName: name, mode, cachingEnabled },
	});

	return newProject;
}

projects.openapi(createProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const body = c.req.valid("json");
	const { organizationId, ...rest } = body;

	const newProject = await createProjectForOrg(organizationId, user.id, rest);

	return c.json(
		{
			project: newProject,
		},
		201,
	);
});

const deleteProject = createRoute({
	method: "delete",
	path: "/{id}",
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
			description: "Project deleted successfully.",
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
			description: "Project not found.",
		},
	},
});

projects.openapi(deleteProject, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs.map((uo) => uo.organization!.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: id,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === "deleted") {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	// Only owners can delete projects
	const userOrg = userOrgs.find(
		(uo) => uo.organizationId === project.organizationId,
	);
	if (!userOrg || userOrg.role !== "owner") {
		throw new HTTPException(403, {
			message: "Only owners can delete projects",
		});
	}

	// Shared session content must not outlive its project. First, so a storage
	// failure leaves the project in place to retry; closing also stops a
	// request still in flight from writing a session back.
	await closeSharedSessions(id);

	await cdb
		.update(tables.project)
		.set({
			status: "deleted",
		})
		.where(eq(tables.project.id, id));

	await logAuditEvent({
		organizationId: project.organizationId,
		userId: user.id,
		action: "project.delete",
		resourceType: "project",
		resourceId: id,
		metadata: { resourceName: project.name },
	});

	return c.json({
		message: "Project deleted successfully",
	});
});

export default projects;
