import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { escapeLikePattern } from "@/lib/like-pattern.js";
import { buildOrganizationSearchFilter } from "@/lib/organization-search.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import { logAuditEvent, logPlatformAuditEvent } from "@llmgateway/audit";
import {
	and,
	asc,
	BLOOD_GATEWAY_SETTING_ID,
	db,
	desc,
	eq,
	inArray,
	invalidateBloodGatewayCache,
	ne,
	or,
	sql,
	tables,
} from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";

export const adminBloodGateway = new OpenAPIHono<ServerTypes>();

adminBloodGateway.use("/*", adminMiddleware);

const MAX_USERS = 10;
const MAX_ORGANIZATIONS = 20;

const settingsSchema = z.object({ enabled: z.boolean() });

const organizationSchema = z.object({
	id: z.string(),
	name: z.string(),
	kind: z.string(),
	plan: z.string(),
	devPlan: z.string(),
	ownerEmail: z.string().nullable(),
	bloodGatewayEnabled: z.boolean(),
});

const organizationColumns = {
	id: tables.organization.id,
	name: tables.organization.name,
	kind: tables.organization.kind,
	plan: tables.organization.plan,
	devPlan: tables.organization.devPlan,
	bloodGatewayEnabled: tables.organization.bloodGatewayEnabled,
};

const notDeleted = sql`${tables.organization.status} is distinct from 'deleted'`;

/** The earliest owner of each organization. */
async function findOwnerEmails(
	organizationIds: string[],
): Promise<Map<string, string>> {
	if (organizationIds.length === 0) {
		return new Map();
	}
	const owners = await db
		.selectDistinctOn([tables.userOrganization.organizationId], {
			organizationId: tables.userOrganization.organizationId,
			email: tables.user.email,
		})
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.user.id, tables.userOrganization.userId))
		.where(
			and(
				inArray(tables.userOrganization.organizationId, organizationIds),
				eq(tables.userOrganization.role, "owner"),
			),
		)
		.orderBy(
			asc(tables.userOrganization.organizationId),
			asc(tables.userOrganization.createdAt),
			asc(tables.user.id),
		);
	return new Map(owners.map((owner) => [owner.organizationId, owner.email]));
}

async function isBloodGatewayEnabled(): Promise<boolean> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: BLOOD_GATEWAY_SETTING_ID },
	});
	return setting?.enabled ?? true;
}

// ==================== Master switch ====================

const getSettings = createRoute({
	method: "get",
	path: "/settings/blood-gateway",
	request: {},
	responses: {
		200: {
			content: { "application/json": { schema: settingsSchema } },
			description:
				"Whether opted-in organizations are forwarded to the Blood gateway.",
		},
	},
});

adminBloodGateway.openapi(getSettings, async (c) => {
	return c.json({ enabled: await isBloodGatewayEnabled() });
});

const updateSettings = createRoute({
	method: "put",
	path: "/settings/blood-gateway",
	request: {
		body: { content: { "application/json": { schema: settingsSchema } } },
	},
	responses: {
		200: {
			content: { "application/json": { schema: settingsSchema } },
			description:
				"Master switch updated. Off forwards nobody and keeps the opted-in organizations.",
		},
	},
});

adminBloodGateway.openapi(updateSettings, async (c) => {
	const user = c.get("user")!;
	const { enabled } = c.req.valid("json");

	await db.transaction(async (tx) => {
		await tx
			.insert(tables.systemSetting)
			.values({ id: BLOOD_GATEWAY_SETTING_ID, enabled })
			.onConflictDoUpdate({
				target: tables.systemSetting.id,
				set: { enabled, updatedAt: new Date() },
			});
		await logPlatformAuditEvent(
			{
				userId: user.id,
				action: "blood_gateway_settings.update",
				resourceType: "system_setting",
				resourceId: BLOOD_GATEWAY_SETTING_ID,
				metadata: { actorEmail: user.email, enabled },
			},
			tx,
		);
	});
	await invalidateBloodGatewayCache();

	return c.json({ enabled });
});

// ==================== Organizations ====================

const listOrganizations = createRoute({
	method: "get",
	path: "/blood-gateway/organizations",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizations: z.array(
							organizationSchema.extend({
								enabledAt: z.string().nullable(),
								enabledBy: z.string().nullable(),
							}),
						),
					}),
				},
			},
			description: "Organizations opted in to the Blood gateway.",
		},
	},
});

adminBloodGateway.openapi(listOrganizations, async (c) => {
	const organizations = await db
		.select(organizationColumns)
		.from(tables.organization)
		.where(and(eq(tables.organization.bloodGatewayEnabled, true), notDeleted))
		.orderBy(asc(tables.organization.name), asc(tables.organization.id));
	const ids = organizations.map((organization) => organization.id);

	const [owners, changes] = await Promise.all([
		findOwnerEmails(ids),
		ids.length === 0
			? []
			: // Only changes are audited, so the last entry of an organization that
				// is on turned it on.
				db
					.selectDistinctOn([tables.auditLog.organizationId], {
						organizationId: tables.auditLog.organizationId,
						createdAt: tables.auditLog.createdAt,
						email: tables.user.email,
					})
					.from(tables.auditLog)
					.leftJoin(tables.user, eq(tables.user.id, tables.auditLog.userId))
					.where(
						and(
							inArray(tables.auditLog.organizationId, ids),
							eq(tables.auditLog.action, "organization.blood_gateway.update"),
						),
					)
					.orderBy(
						asc(tables.auditLog.organizationId),
						desc(tables.auditLog.createdAt),
					),
	]);
	const changeById = new Map(
		changes.map((change) => [change.organizationId, change]),
	);

	return c.json({
		organizations: organizations.map((organization) => {
			const change = changeById.get(organization.id);
			return {
				...organization,
				ownerEmail: owners.get(organization.id) ?? null,
				enabledAt: change?.createdAt.toISOString() ?? null,
				enabledBy: change?.email ?? null,
			};
		}),
	});
});

const searchAccounts = createRoute({
	method: "get",
	path: "/blood-gateway/search",
	request: {
		query: z.object({ q: z.string().trim().min(2).max(200) }),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						users: z.array(
							z.object({
								id: z.string(),
								email: z.string(),
								name: z.string().nullable(),
								organizations: z.array(
									organizationSchema.extend({ role: z.string() }),
								),
							}),
						),
						// By their own name, billing email or id.
						organizations: z.array(organizationSchema),
					}),
				},
			},
			description:
				"Users by email or name with the organizations they belong to, and organizations by name or id.",
		},
	},
});

adminBloodGateway.openapi(searchAccounts, async (c) => {
	const { q } = c.req.valid("query");
	const term = q.toLowerCase();
	const pattern = `%${escapeLikePattern(term)}%`;

	const [users, matches] = await Promise.all([
		db
			.select({
				id: tables.user.id,
				email: tables.user.email,
				name: tables.user.name,
			})
			.from(tables.user)
			.where(
				or(
					sql`LOWER(${tables.user.email}) LIKE ${pattern} ESCAPE '\\'`,
					sql`LOWER(${tables.user.name}) LIKE ${pattern} ESCAPE '\\'`,
				),
			)
			.orderBy(
				desc(sql`LOWER(${tables.user.email}) = ${term}`),
				asc(tables.user.email),
			)
			.limit(MAX_USERS),
		db
			.select(organizationColumns)
			.from(tables.organization)
			.where(and(buildOrganizationSearchFilter(q), notDeleted))
			.orderBy(
				desc(sql`LOWER(${tables.organization.name}) = ${term}`),
				asc(tables.organization.name),
				asc(tables.organization.id),
			)
			.limit(MAX_ORGANIZATIONS),
	]);

	const memberships =
		users.length === 0
			? []
			: await db
					.select({
						...organizationColumns,
						userId: tables.userOrganization.userId,
						role: tables.userOrganization.role,
					})
					.from(tables.userOrganization)
					.innerJoin(
						tables.organization,
						eq(tables.organization.id, tables.userOrganization.organizationId),
					)
					.where(
						and(
							inArray(
								tables.userOrganization.userId,
								users.map((user) => user.id),
							),
							notDeleted,
						),
					)
					.orderBy(asc(tables.organization.name), asc(tables.organization.id));

	// The shared filter also finds organizations by a member's email; those are
	// listed under the member already.
	const listed = new Set(memberships.map((membership) => membership.id));
	const organizations = matches.filter(({ id }) => !listed.has(id));
	const owners = await findOwnerEmails([
		...listed,
		...organizations.map(({ id }) => id),
	]);
	const ownerEmail = (id: string) => owners.get(id) ?? null;

	return c.json({
		users: users.map((user) => ({
			...user,
			organizations: memberships
				.filter((membership) => membership.userId === user.id)
				.map(({ userId: _userId, ...membership }) => ({
					...membership,
					ownerEmail: ownerEmail(membership.id),
				})),
		})),
		organizations: organizations.map((organization) => ({
			...organization,
			ownerEmail: ownerEmail(organization.id),
		})),
	});
});

const updateOrganization = createRoute({
	method: "patch",
	path: "/organizations/{orgId}/blood-gateway",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ bloodGatewayEnabled: z.boolean() }),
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
						bloodGatewayEnabled: z.boolean(),
					}),
				},
			},
			description: "Opt-in to the Blood gateway updated.",
		},
		404: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "Organization not found.",
		},
	},
});

adminBloodGateway.openapi(updateOrganization, async (c) => {
	const user = c.get("user")!;
	const { orgId } = c.req.valid("param");
	const { bloodGatewayEnabled } = c.req.valid("json");

	// No row changes when the flag already has this value, whoever set it.
	const [changed] = await db
		.update(tables.organization)
		.set({ bloodGatewayEnabled })
		.where(
			and(
				eq(tables.organization.id, orgId),
				notDeleted,
				ne(tables.organization.bloodGatewayEnabled, bloodGatewayEnabled),
			),
		)
		.returning({ id: tables.organization.id });

	if (changed) {
		await logAuditEvent({
			organizationId: orgId,
			userId: user.id,
			action: "organization.blood_gateway.update",
			resourceType: "organization",
			resourceId: orgId,
			metadata: {
				changes: {
					bloodGatewayEnabled: {
						old: !bloodGatewayEnabled,
						new: bloodGatewayEnabled,
					},
				},
			},
		});
	} else {
		const [existing] = await db
			.select({ id: tables.organization.id })
			.from(tables.organization)
			.where(and(eq(tables.organization.id, orgId), notDeleted));
		if (!existing) {
			throw new HTTPException(404, { message: "Organization not found" });
		}
	}
	await invalidateBloodGatewayCache();

	return c.json({
		message: "Blood gateway opt-in updated successfully",
		bloodGatewayEnabled,
	});
});
