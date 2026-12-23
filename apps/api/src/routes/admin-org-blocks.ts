import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	describeUnblock,
	previewUnblock,
	unblockOrganization,
	updateOrganizationBlockReason,
} from "@/lib/organization-blocks.js";
import {
	isBlockedAddressFlagEnabled,
	setBlockedAddressFlagEnabled,
	setSignInRecordsEnabled,
} from "@/lib/sign-in-record.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import {
	addOrganizationNote,
	and,
	count,
	db,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	ORGANIZATION_BLOCK_CATEGORIES,
	ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH,
	ORGANIZATION_BLOCK_SOURCES,
	signInRecordsEnabledSince,
	tables,
} from "@llmgateway/db";
import {
	ACCOUNT_BLOCK_REASONS,
	customerBlockReason,
} from "@llmgateway/shared/account-block";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

/**
 * Staff-only block records, internal notes, sign-in records and the
 * blocked-address review flag. Full-access admins only, reads included
 * (ADMIN_ONLY_ROUTES).
 */
export const adminOrgBlocks = new OpenAPIHono<ServerTypes>();

adminOrgBlocks.use("/*", adminMiddleware);

function actor(c: Context<ServerTypes>): { id: string; email: string } {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	return { id: user.id, email: user.email };
}

const messageSchema = z.object({ message: z.string() });

const userRefSchema = z
	.object({ id: z.string(), email: z.string(), name: z.string().nullable() })
	.nullable();

const blockSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	category: z.enum(ORGANIZATION_BLOCK_CATEGORIES),
	internalComment: z.string(),
	customerReason: z.string().nullable(),
	source: z.enum(ORGANIZATION_BLOCK_SOURCES),
	blockedBy: userRefSchema,
	parentBlockId: z.string().nullable(),
	deactivatedUserCount: z.number(),
	unblockedAt: z.string().nullable(),
	unblockedBy: userRefSchema,
	unblockComment: z.string().nullable(),
});

const noteSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	category: z.enum(ORGANIZATION_BLOCK_CATEGORIES).nullable(),
	body: z.string(),
	author: userRefSchema,
});

const getNotes = createRoute({
	method: "get",
	path: "/organizations/{orgId}/notes",
	request: { params: z.object({ orgId: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organization: z.object({
							id: z.string(),
							status: z.string().nullable(),
							blockReason: z.string().nullable(),
							// What the customer reads for it.
							shownReason: z.string().nullable(),
							deactivatedMemberCount: z.number(),
						}),
						blocks: z.array(blockSchema),
						notes: z.array(noteSchema),
					}),
				},
			},
			description: "Block history and internal notes of the organization.",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Organization not found.",
		},
	},
});

async function usersById(
	ids: (string | null)[],
): Promise<Map<string, { id: string; email: string; name: string | null }>> {
	const unique = [...new Set(ids.filter((id): id is string => !!id))];
	if (unique.length === 0) {
		return new Map();
	}
	const rows = await db
		.select({
			id: tables.user.id,
			email: tables.user.email,
			name: tables.user.name,
		})
		.from(tables.user)
		.where(inArray(tables.user.id, unique));
	return new Map(rows.map((row) => [row.id, row]));
}

adminOrgBlocks.openapi(getNotes, async (c) => {
	const { orgId } = c.req.valid("param");
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
		columns: { id: true, status: true, blockReason: true },
	});
	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
	const [blocks, notes, [deactivated]] = await Promise.all([
		db
			.select()
			.from(tables.organizationBlock)
			.where(eq(tables.organizationBlock.organizationId, orgId))
			.orderBy(desc(tables.organizationBlock.createdAt))
			.limit(100),
		db
			.select()
			.from(tables.organizationNote)
			.where(eq(tables.organizationNote.organizationId, orgId))
			.orderBy(desc(tables.organizationNote.createdAt))
			.limit(200),
		db
			.select({ count: count() })
			.from(tables.userOrganization)
			.innerJoin(
				tables.user,
				eq(tables.user.id, tables.userOrganization.userId),
			)
			.where(
				and(
					eq(tables.userOrganization.organizationId, orgId),
					eq(tables.user.status, "deactivated"),
				),
			),
	]);
	const users = await usersById([
		...blocks.flatMap((b) => [b.blockedByUserId, b.unblockedByUserId]),
		...notes.map((n) => n.authorUserId),
	]);
	const ref = (id: string | null) => (id ? (users.get(id) ?? null) : null);
	return c.json(
		{
			organization: {
				id: org.id,
				status: org.status ?? null,
				blockReason: org.blockReason,
				shownReason: customerBlockReason(org.blockReason),
				deactivatedMemberCount: deactivated?.count ?? 0,
			},
			blocks: blocks.map((b) => ({
				id: b.id,
				createdAt: b.createdAt.toISOString(),
				category: b.category,
				internalComment: b.internalComment,
				customerReason: b.customerReason,
				source: b.source,
				blockedBy: ref(b.blockedByUserId),
				parentBlockId: b.parentBlockId,
				deactivatedUserCount: b.deactivatedUserIds.length,
				unblockedAt: b.unblockedAt?.toISOString() ?? null,
				unblockedBy: ref(b.unblockedByUserId),
				unblockComment: b.unblockComment,
			})),
			notes: notes.map((n) => ({
				id: n.id,
				createdAt: n.createdAt.toISOString(),
				category: n.category,
				body: n.body,
				author: ref(n.authorUserId),
			})),
		},
		200,
	);
});

const addNote = createRoute({
	method: "post",
	path: "/organizations/{orgId}/notes",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						body: z
							.string()
							.trim()
							.min(1)
							.max(ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH),
						category: z.enum(ORGANIZATION_BLOCK_CATEGORIES).optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: z.object({ id: z.string() }) } },
			description: "Note added.",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Organization not found.",
		},
	},
});

adminOrgBlocks.openapi(addNote, async (c) => {
	const { orgId } = c.req.valid("param");
	const { body, category } = c.req.valid("json");
	const org = await db.query.organization.findFirst({
		where: { id: { eq: orgId } },
		columns: { id: true },
	});
	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
	const id = await addOrganizationNote(db, {
		organizationId: orgId,
		body,
		category: category ?? null,
		authorUserId: actor(c).id,
	});
	return c.json({ id }, 200);
});

const previewMemberSchema = z.object({
	id: z.string(),
	name: z.string().nullable(),
	email: z.string(),
	blockReason: z.string().nullable(),
	// Blocked organizations that keep the member deactivated.
	heldBy: z.array(z.object({ id: z.string(), name: z.string() })),
});

const getUnblockPreview = createRoute({
	method: "get",
	path: "/organizations/{orgId}/unblock-preview",
	request: { params: z.object({ orgId: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						active: z.boolean(),
						// Lifted only through the child-safety review queue.
						heldByChildSafetyReview: z.boolean(),
						// Blocked with it, and what an unblock leaves them as.
						organizations: z.array(
							z.object({
								id: z.string(),
								name: z.string(),
								outcome: z.enum(["active", "suspended", "blocked"]),
							}),
						),
						// Deactivated by its blocks: restored by an unblock.
						recordedMembers: z.array(previewMemberSchema),
						// Deactivated, but no open record says why: restored when picked.
						unaccountedMembers: z.array(previewMemberSchema),
					}),
				},
			},
			description: "What unblocking the organization would do now.",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Organization not found.",
		},
	},
});

adminOrgBlocks.openapi(getUnblockPreview, async (c) => {
	return c.json(await previewUnblock(c.req.valid("param").orgId), 200);
});

const unblock = createRoute({
	method: "post",
	path: "/organizations/{orgId}/unblock",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						internalComment: z
							.string()
							.trim()
							.min(1)
							.max(ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH),
						// Members to restore although no open record accounts for them
						// (`unaccountedMembers` of the preview).
						restoreUserIds: z.array(z.string()).max(1000).optional(),
						// Leave members another blocked organization holds deactivated
						// instead of refusing.
						keepHeldMembers: z.boolean().optional(),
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
						message: z.string(),
						restoredOrganizationIds: z.array(z.string()),
						stillSuspendedOrganizationIds: z.array(z.string()),
						restoredUserIds: z.array(z.string()),
						heldUserIds: z.array(z.string()),
						stillDeactivatedUserIds: z.array(z.string()),
					}),
				},
			},
			description:
				"Organization, those blocked with it and the members its blocks deactivated are active again. On an active organization, restores the picked members.",
		},
		400: {
			content: { "application/json": { schema: messageSchema } },
			description: "No comment, or a picked user is not a deactivated member.",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Organization not found.",
		},
		409: {
			content: { "application/json": { schema: messageSchema } },
			description:
				"Not blocked, held by a child-safety review case, or another blocked organization holds members and keepHeldMembers is not set.",
		},
	},
});

adminOrgBlocks.openapi(unblock, async (c) => {
	const { orgId } = c.req.valid("param");
	const outcome = await unblockOrganization(
		orgId,
		actor(c),
		c.req.valid("json"),
	);
	return c.json({ message: describeUnblock(orgId, outcome), ...outcome }, 200);
});

const updateBlockReason = createRoute({
	method: "patch",
	path: "/organizations/{orgId}/block-reason",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({ reason: z.enum(ACCOUNT_BLOCK_REASONS) }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizationIds: z.array(z.string()),
						userIds: z.array(z.string()),
					}),
				},
			},
			description: "Customer-visible reason changed; the block stays.",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Organization not found.",
		},
		409: {
			content: { "application/json": { schema: messageSchema } },
			description: "Not blocked, or held by a child-safety review case.",
		},
	},
});

adminOrgBlocks.openapi(updateBlockReason, async (c) => {
	return c.json(
		await updateOrganizationBlockReason(
			c.req.valid("param").orgId,
			actor(c),
			c.req.valid("json").reason,
		),
		200,
	);
});

const blockedAddressFlagSchema = z.object({ enabled: z.boolean() });

const getBlockedAddressFlag = createRoute({
	method: "get",
	path: "/settings/blocked-address-flag",
	request: {},
	responses: {
		200: {
			content: { "application/json": { schema: blockedAddressFlagSchema } },
			description:
				"Whether sign-ups and sign-ins from a blocked account's address are flagged for review.",
		},
	},
});

const putBlockedAddressFlag = createRoute({
	method: "put",
	path: "/settings/blocked-address-flag",
	request: {
		body: {
			content: { "application/json": { schema: blockedAddressFlagSchema } },
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: blockedAddressFlagSchema } },
			description: "Updated blocked-address flag setting.",
		},
	},
});

adminOrgBlocks.openapi(getBlockedAddressFlag, async (c) => {
	return c.json({ enabled: await isBlockedAddressFlagEnabled() }, 200);
});

adminOrgBlocks.openapi(putBlockedAddressFlag, async (c) => {
	const { enabled } = c.req.valid("json");
	await setBlockedAddressFlagEnabled(enabled);
	return c.json({ enabled: await isBlockedAddressFlagEnabled() }, 200);
});

const signInRecordsSchema = z.object({ enabled: z.boolean() });

const getSignInRecords = createRoute({
	method: "get",
	path: "/settings/sign-in-records",
	request: {},
	responses: {
		200: {
			content: { "application/json": { schema: signInRecordsSchema } },
			description: "Whether sign-in addresses are recorded and retained.",
		},
	},
});

const putSignInRecords = createRoute({
	method: "put",
	path: "/settings/sign-in-records",
	request: {
		body: {
			content: { "application/json": { schema: signInRecordsSchema } },
		},
	},
	responses: {
		200: {
			content: { "application/json": { schema: signInRecordsSchema } },
			description: "Updated sign-in records setting.",
		},
	},
});

adminOrgBlocks.openapi(getSignInRecords, async (c) => {
	return c.json({ enabled: !!(await signInRecordsEnabledSince(db)) }, 200);
});

adminOrgBlocks.openapi(putSignInRecords, async (c) => {
	await setSignInRecordsEnabled(c.req.valid("json").enabled);
	return c.json({ enabled: !!(await signInRecordsEnabledSince(db)) }, 200);
});

const signInFlagSchema = z.object({
	id: z.string(),
	flaggedAt: z.string(),
	source: z.enum(["signup", "signin"]).nullable(),
	ipAddress: z.string(),
	userAgent: z.string(),
	user: userRefSchema,
	matchedUser: userRefSchema,
	reviewedAt: z.string().nullable(),
});

const listSignInFlags = createRoute({
	method: "get",
	path: "/sign-in-flags",
	request: {
		query: z.object({
			status: z.enum(["open", "all"]).default("open").optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ flags: z.array(signInFlagSchema) }),
				},
			},
			description: "Sign-ups and sign-ins from a blocked account's address.",
		},
	},
});

adminOrgBlocks.openapi(listSignInFlags, async (c) => {
	const { status } = c.req.valid("query");
	const r = tables.signInRecord;
	const rows = await db
		.select()
		.from(r)
		.where(
			and(
				isNotNull(r.flaggedAt),
				status === "all" ? undefined : isNull(r.flagReviewedAt),
			),
		)
		.orderBy(desc(r.flaggedAt))
		.limit(200);
	const users = await usersById(
		rows.flatMap((row) => [row.userId, row.flagMatchedUserId]),
	);
	return c.json(
		{
			flags: rows.map((row) => ({
				id: row.id,
				flaggedAt: (row.flaggedAt ?? row.lastSeenAt).toISOString(),
				source: row.flagSource,
				ipAddress: row.ipAddress,
				userAgent: row.userAgent,
				user: users.get(row.userId) ?? null,
				matchedUser: row.flagMatchedUserId
					? (users.get(row.flagMatchedUserId) ?? null)
					: null,
				reviewedAt: row.flagReviewedAt?.toISOString() ?? null,
			})),
		},
		200,
	);
});

const reviewSignInFlag = createRoute({
	method: "post",
	path: "/sign-in-flags/{id}/review",
	request: { params: z.object({ id: z.string() }) },
	responses: {
		200: {
			content: { "application/json": { schema: messageSchema } },
			description: "Flag marked reviewed.",
		},
		404: {
			content: { "application/json": { schema: messageSchema } },
			description: "Flag not found.",
		},
	},
});

adminOrgBlocks.openapi(reviewSignInFlag, async (c) => {
	const { id } = c.req.valid("param");
	const r = tables.signInRecord;
	const updated = await db
		.update(r)
		.set({ flagReviewedAt: new Date(), flagReviewedByUserId: actor(c).id })
		.where(and(eq(r.id, id), isNotNull(r.flaggedAt)))
		.returning({ id: r.id });
	if (updated.length === 0) {
		throw new HTTPException(404, { message: "Flag not found" });
	}
	return c.json({ message: "Flag marked reviewed" }, 200);
});
