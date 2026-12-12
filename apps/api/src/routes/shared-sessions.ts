import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { userHasProjectAccess } from "@/utils/authorization.js";
import { createRoute } from "@/utils/create-route.js";
import {
	isZeroDataRetentionEnabled,
	zdrSharedSessionsConflictMessage,
} from "@/utils/zdr-settings.js";

import { logAuditEvent } from "@llmgateway/audit";
import {
	db,
	drizzleCache,
	eq,
	getTableName,
	sql,
	tables,
} from "@llmgateway/db";
import { hasOrganizationEnterpriseFeature } from "@llmgateway/shared/enterprise-license";
import { canManageProject } from "@llmgateway/shared/organization-roles";
import {
	resolveSharedSessionsConfig,
	sharedSessionsConfigSchema,
} from "@llmgateway/shared/shared-sessions";
import {
	deleteSharedSession,
	deleteSharedSessions,
	getSharedSession,
	listSharedSessionSummaries,
	saveSharedSessionPolicy,
	sharedSessionAgentLabel,
	type SharedSessionSummary,
} from "@llmgateway/shared-sessions";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const sharedSessions = new OpenAPIHono<ServerTypes>();

for (const path of ["/:id/shared-sessions", "/:id/shared-sessions/*"]) {
	sharedSessions.use(path, async (c, next) => {
		c.header("Cache-Control", "private, no-store");
		await next();
	});
}

const projectParams = z.object({ id: z.string() });
const sessionParams = projectParams.extend({
	sessionId: z.string().regex(/^[a-f0-9]{32}$/),
});

const settingsSchema = z.object({
	settings: sharedSessionsConfigSchema,
	// The organization's enterprise plan includes shared sessions.
	available: z.boolean(),
	zeroDataRetention: z.boolean(),
	canManage: z.boolean(),
});

const sessionSchema = z.object({
	id: z.string(),
	sessionId: z.string(),
	agent: z.string(),
	agentLabel: z.string(),
	model: z.string().nullable(),
	workspace: z.string().nullable(),
	title: z.string(),
	turnCount: z.number(),
	requestCount: z.number(),
	startedAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
	ownerId: z.string(),
	ownerName: z.string().nullable(),
	// Only for members who manage the project.
	ownerEmail: z.string().nullable(),
	isOwn: z.boolean(),
});

const sessionDetailSchema = sessionSchema.extend({
	turns: z.array(
		z.object({
			kind: z.enum(["prompt", "answer"]),
			text: z.string(),
			at: z.string().datetime(),
		}),
	),
	files: z.array(z.string()),
});

/**
 * Members with access to the project may read; changing settings needs an
 * organization owner or admin, or a project admin.
 */
async function loadProjectAccess(c: Context<ServerTypes>, projectId: string) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	if (!(await userHasProjectAccess(user.id, projectId))) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId } },
		with: { organization: true },
	});
	if (!project?.organization || project.status === "deleted") {
		throw new HTTPException(404, { message: "Project not found" });
	}
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: user.id },
			organizationId: { eq: project.organizationId },
		},
		columns: { role: true },
	});
	return {
		user,
		project,
		organization: project.organization,
		canManage: canManageProject(membership?.role),
		settings: resolveSharedSessionsConfig(project.sharedSessions),
	};
}

type ProjectAccess = Awaited<ReturnType<typeof loadProjectAccess>>;

/** Managers see the whole project; so does everyone once it is shared. */
function seesProject(access: ProjectAccess): boolean {
	return access.canManage || access.settings.scope === "project";
}

async function serialize(
	sessions: readonly SharedSessionSummary[],
	access: ProjectAccess,
) {
	const ownerIds = [...new Set(sessions.map((session) => session.ownerId))];
	const owners = ownerIds.length
		? await db.query.user.findMany({
				where: { id: { in: ownerIds } },
				columns: { id: true, name: true, email: true },
			})
		: [];
	const ownersById = new Map(owners.map((owner) => [owner.id, owner]));
	return sessions.map((session) => {
		const owner = ownersById.get(session.ownerId);
		return {
			id: session.id,
			sessionId: session.sessionId,
			agent: session.agent,
			agentLabel: sharedSessionAgentLabel(session.agent),
			model: session.model,
			workspace: session.workspace,
			title: session.title,
			turnCount: session.turnCount,
			requestCount: session.requestCount,
			startedAt: new Date(session.startedAt).toISOString(),
			updatedAt: new Date(session.updatedAt).toISOString(),
			ownerId: session.ownerId,
			ownerName: owner?.name ?? null,
			ownerEmail: access.canManage ? (owner?.email ?? null) : null,
			isOwn: session.ownerId === access.user.id,
		};
	});
}

sharedSessions.openapi(
	createRoute({
		method: "get",
		path: "/{id}/shared-sessions/settings",
		request: { params: projectParams },
		responses: {
			200: {
				content: { "application/json": { schema: settingsSchema } },
				description: "Shared session settings of the project",
			},
		},
	}),
	async (c) => {
		const access = await loadProjectAccess(c, c.req.valid("param").id);
		return c.json({
			settings: access.settings,
			available: hasOrganizationEnterpriseFeature(
				access.organization,
				"shared_sessions",
			),
			zeroDataRetention: isZeroDataRetentionEnabled(access.organization),
			canManage: access.canManage,
		});
	},
);

sharedSessions.openapi(
	createRoute({
		method: "put",
		path: "/{id}/shared-sessions/settings",
		request: {
			params: projectParams,
			body: {
				content: { "application/json": { schema: sharedSessionsConfigSchema } },
				required: true,
			},
		},
		responses: {
			200: {
				content: { "application/json": { schema: settingsSchema } },
				description: "Updated shared session settings",
			},
		},
	}),
	async (c) => {
		const access = await loadProjectAccess(c, c.req.valid("param").id);
		if (!access.canManage) {
			throw new HTTPException(403, {
				message:
					"Only organization owners and admins or project admins can change shared session settings",
			});
		}
		const settings = c.req.valid("json");
		const available = hasOrganizationEnterpriseFeature(
			access.organization,
			"shared_sessions",
		);
		const zeroDataRetention = isZeroDataRetentionEnabled(access.organization);
		// Sharing stays on only with the plan and without ZDR; an organization
		// that lost either can always turn it off.
		if (settings.enabled && !available) {
			throw new HTTPException(403, {
				message: "Shared sessions are not included in your enterprise plan",
			});
		}
		if (settings.enabled && zeroDataRetention) {
			throw new HTTPException(400, {
				message: zdrSharedSessionsConflictMessage,
			});
		}
		const previous = access.settings;
		// One save at a time per project, so the stored sessions and the policy
		// that requests in flight are held to follow the row written last.
		await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`shared-sessions:${access.project.id}`}))`,
			);
			await tx
				.update(tables.project)
				.set({ sharedSessions: settings })
				.where(eq(tables.project.id, access.project.id));
			// Repeats safely, so saving again repairs a failed attempt.
			if (!(await saveSharedSessionPolicy(access.project.id, settings))) {
				// Deleted since its access was checked.
				throw new HTTPException(404, { message: "Project not found" });
			}
		});
		// Written through the plain client: evict the gateway's copy of the row.
		await drizzleCache.onMutate({ tables: [getTableName(tables.project)] });
		await logAuditEvent({
			organizationId: access.organization.id,
			userId: access.user.id,
			action: "shared_sessions.update",
			resourceType: "project",
			resourceId: access.project.id,
			metadata: {
				resourceName: access.project.name,
				changes: { sharedSessions: { old: previous, new: settings } },
			},
		});
		return c.json({
			settings,
			available,
			zeroDataRetention,
			canManage: true,
		});
	},
);

sharedSessions.openapi(
	createRoute({
		method: "get",
		path: "/{id}/shared-sessions",
		request: {
			params: projectParams,
			query: z.object({
				limit: z.coerce.number().int().min(1).max(100).default(50),
				offset: z.coerce.number().int().min(0).max(1000).default(0),
			}),
		},
		responses: {
			200: {
				content: {
					"application/json": {
						schema: z.object({
							sessions: z.array(sessionSchema),
							total: z.number(),
							// Whose sessions the caller sees.
							visibility: z.enum(["project", "member"]),
						}),
					},
				},
				description: "Shared sessions of the project, newest first",
			},
		},
	}),
	async (c) => {
		const access = await loadProjectAccess(c, c.req.valid("param").id);
		const { limit, offset } = c.req.valid("query");
		const all = seesProject(access);
		const { sessions, total } = await listSharedSessionSummaries({
			projectId: access.project.id,
			ownerId: all ? undefined : access.user.id,
			limit,
			offset,
		});
		return c.json({
			sessions: await serialize(sessions, access),
			total,
			visibility: all ? ("project" as const) : ("member" as const),
		});
	},
);

sharedSessions.openapi(
	createRoute({
		method: "get",
		path: "/{id}/shared-sessions/{sessionId}",
		request: { params: sessionParams },
		responses: {
			200: {
				content: {
					"application/json": {
						schema: z.object({ session: sessionDetailSchema }),
					},
				},
				description: "One shared session with its stored turns",
			},
		},
	}),
	async (c) => {
		const { id, sessionId } = c.req.valid("param");
		const access = await loadProjectAccess(c, id);
		const session = await getSharedSession(access.project.id, sessionId);
		if (
			!session ||
			(!seesProject(access) && session.ownerId !== access.user.id)
		) {
			throw new HTTPException(404, { message: "Shared session not found" });
		}
		const [summary] = await serialize([session], access);
		return c.json({
			session: {
				...summary,
				turns: session.turns.map((turn) => ({
					kind: turn.kind,
					text: turn.text,
					at: new Date(turn.at).toISOString(),
				})),
				files: session.files,
			},
		});
	},
);

sharedSessions.openapi(
	createRoute({
		method: "delete",
		path: "/{id}/shared-sessions/{sessionId}",
		request: { params: sessionParams },
		responses: {
			200: {
				content: {
					"application/json": { schema: z.object({ success: z.boolean() }) },
				},
				description: "Shared session deleted",
			},
		},
	}),
	async (c) => {
		const { id, sessionId } = c.req.valid("param");
		const access = await loadProjectAccess(c, id);
		const session = await getSharedSession(access.project.id, sessionId);
		// A member may delete their own sessions; the rest is for managers.
		if (!session || (!access.canManage && session.ownerId !== access.user.id)) {
			throw new HTTPException(404, { message: "Shared session not found" });
		}
		await deleteSharedSession(access.project.id, sessionId);
		await logAuditEvent({
			organizationId: access.organization.id,
			userId: access.user.id,
			action: "shared_sessions.delete",
			resourceType: "shared_session",
			resourceId: sessionId,
			metadata: {
				projectId: access.project.id,
				agent: session.agent,
				targetUserId: session.ownerId,
			},
		});
		return c.json({ success: true });
	},
);

sharedSessions.openapi(
	createRoute({
		method: "delete",
		path: "/{id}/shared-sessions",
		request: { params: projectParams },
		responses: {
			200: {
				content: {
					"application/json": { schema: z.object({ deleted: z.number() }) },
				},
				description:
					"Deleted every shared session of the project for a manager, otherwise the caller's own",
			},
		},
	}),
	async (c) => {
		const access = await loadProjectAccess(c, c.req.valid("param").id);
		const deleted = await deleteSharedSessions(
			access.project.id,
			access.canManage ? undefined : access.user.id,
		);
		await logAuditEvent({
			organizationId: access.organization.id,
			userId: access.user.id,
			action: "shared_sessions.delete",
			resourceType: "project",
			resourceId: access.project.id,
			metadata: {
				resourceName: access.project.name,
				deleted,
				scope: access.canManage ? "project" : "member",
			},
		});
		return c.json({ deleted });
	},
);
