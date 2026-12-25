import { OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import {
	preserveAnsweredToolCalls,
	copyToolHistory,
	toolHistoryMetadata,
} from "@/lib/connectors/tool-approval.js";
import { hasActiveApiKey } from "@/lib/hasActiveApiKey.js";
import {
	getActiveUserOrganizationIds,
	userHasOrganizationAccess,
} from "@/utils/authorization.js";
import { createRoute } from "@/utils/create-route.js";
import { awardLoungePoints } from "@/utils/lounge-points.js";
import { buildOrgHistoryFilter } from "@/utils/org-history-filter.js";

import {
	db,
	tables,
	asc,
	desc,
	eq,
	gt,
	count,
	and,
	isNull,
	isNotNull,
	sql,
	or,
	ilike,
	lt,
	lte,
} from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";

const chats = new OpenAPIHono<ServerTypes>();

// Schemas
const chatSchema = z.object({
	id: z.string(),
	title: z.string(),
	model: z.string(),
	status: z.enum(["active", "archived", "deleted"]),
	webSearch: z.boolean(),
	pinned: z.boolean(),
	comparisonEnabled: z.boolean(),
	shareId: z.string().nullable(),
	sharedAt: z.string().datetime().nullable(),
	orgShares: z.array(z.object({ id: z.string(), organizationId: z.string() })),
	projectId: z.string().nullable(),
	createdAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
	messageCount: z.number(),
});

const messageSchema = z.object({
	id: z.string(),
	role: z.enum(["user", "assistant", "system"]),
	content: z.string().nullable(),
	images: z.string().nullable(), // JSON string
	audios: z.string().nullable(), // JSON string of audio attachments
	documents: z.string().nullable().optional(), // JSON string of document attachments
	reasoning: z.string().nullable(), // Reasoning content
	tools: z.string().nullable(), // JSON string of tool parts
	sources: z.string().nullable(), // JSON string of web search source citations
	metadata: z.record(z.string(), z.unknown()).nullable(),
	sequence: z.number(),
	createdAt: z.string().datetime(),
});

const shareSchema = z.object({
	id: z.string(),
	allowDiscovery: z.boolean(),
	allowForking: z.boolean(),
	url: z.string(),
	createdAt: z.string().datetime(),
	organizationId: z.string().nullable().optional(),
});

const shareChatSchema = z
	.object({
		visibility: z.enum(["public", "organization"]),
		organizationId: z.string().min(1).optional(),
		allowDiscovery: z.boolean().default(false),
		allowForking: z.boolean().default(false),
	})
	.superRefine((body, ctx) => {
		if ((body.visibility === "organization") !== Boolean(body.organizationId)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					"Organization visibility requires an organization; public visibility must not include one.",
			});
		}
		if (body.visibility === "organization" && body.allowDiscovery) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "Organization shares cannot be listed publicly.",
			});
		}
	});

const orgShareListItemSchema = z.object({
	id: z.string(),
	title: z.string(),
	model: z.string(),
	createdAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
});

const orgShareSchema = z.object({
	id: z.string(),
	allowForking: z.boolean(),
	title: z.string(),
	model: z.string(),
	createdAt: z.string().datetime(),
	messages: z.array(
		z.object({
			id: z.string(),
			role: z.enum(["user", "assistant", "system"]),
			content: z.string().nullable(),
			images: z.string().nullable(),
			audios: z.string().nullable().optional(),
			documents: z.string().nullable().optional(),
			reasoning: z.string().nullable(),
			tools: z.string().nullable(),
			sources: z.string().nullable(),
			metadata: z.record(z.string(), z.unknown()).nullable().optional(),
			sequence: z.number(),
			createdAt: z.string().datetime(),
		}),
	),
});

const sharedMessageSnapshotSchema = z.array(
	z.object({
		id: z.string(),
		role: z.enum(["user", "assistant", "system"]),
		content: z.string().nullable(),
		images: z.string().nullable(),
		audios: z.string().nullable().optional(),
		documents: z.string().nullable().optional(),
		reasoning: z.string().nullable(),
		tools: z.string().nullable(),
		sources: z.string().nullable().optional(),
		metadata: z.record(z.string(), z.unknown()).nullable().optional(),
		sequence: z.number(),
		createdAt: z.string().datetime(),
	}),
);

const createChatSchema = z.object({
	title: z.string().min(1).max(200),
	model: z.string().min(1),
	webSearch: z.boolean().optional().default(false),
	comparisonEnabled: z.boolean().optional().default(false),
	parentChatId: z.string().trim().min(1).optional(),
	// Organization context the chat is created under (the dedicated Chat org for
	// the "Chat plan" context, or a real org). Used to separate chat history.
	organizationId: z.string().trim().min(1).optional(),
	// Chat project (knowledge base) the chat belongs to.
	projectId: z.string().trim().min(1).optional(),
});

const updateChatSchema = z.object({
	title: z.string().min(1).max(200).optional(),
	model: z.string().min(1).optional(),
	webSearch: z.boolean().optional(),
	comparisonEnabled: z.boolean().optional(),
	status: z.enum(["active", "archived"]).optional(),
	pinned: z.boolean().optional(),
});

const forkChatResponseSchema = z.object({
	chat: z.object({
		id: z.string(),
	}),
});

const createMessageSchema = z
	.object({
		id: z.string().min(1).max(128).optional(),
		replyToId: z.string().min(1).max(128).optional(),
		role: z.enum(["user", "assistant", "system"]),
		content: z.string().optional(),
		images: z.string().optional(), // JSON string
		audios: z.string().optional(), // JSON string of audio attachments
		documents: z.string().optional(), // JSON string of document attachments
		reasoning: z.string().optional(), // Reasoning content
		tools: z.string().optional(), // Tool parts JSON
		sources: z.string().optional(), // Web search source citations JSON
		metadata: z.record(z.string(), z.unknown()).optional(),
	})
	.refine(
		(data) =>
			data.content ||
			data.images ||
			data.audios ||
			data.documents ||
			data.reasoning ||
			data.tools ||
			data.sources,
		{
			message:
				"Either content, images, audios, documents, reasoning, tools, or sources must be provided",
		},
	);

const editMessageFields = z
	.object({
		content: z.string().optional(),
		images: z.string().optional(),
		audios: z.string().optional(),
	})
	.refine((data) => data.content || data.images || data.audios, {
		message: "Either content, images, or audios must be provided",
	});

// Old servers reject a nested edit instead of silently ignoring a preservation flag.
const updateMessageSchema = z.union([
	z.object({ revision: editMessageFields }),
	editMessageFields,
]);

type ChatTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function withChatLock<T>(
	userId: string,
	write: (tx: ChatTransaction) => Promise<T>,
) {
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${"chat-limit:" + userId}))`,
		);
		return await write(tx);
	});
}

async function enforceActiveChatLimit(
	userId: string,
	database: ChatTransaction,
) {
	const isUnlimited = await hasActiveApiKey(userId, database);
	if (isUnlimited) {
		return;
	}

	const chatCount = await database
		.select({ count: count() })
		.from(tables.chat)
		.where(
			and(
				eq(tables.chat.userId, userId),
				eq(tables.chat.status, "active"),
				isNull(tables.chat.parentChatId),
			),
		);

	if (chatCount[0].count >= 3) {
		throw new HTTPException(400, {
			message: "FREE_LIMIT_REACHED",
		});
	}
}

function getForkedChatTitle(title: string) {
	const maxTitleLength = 200;
	const versionMatch = title.match(/^(.*) v(\d+)$/);
	const base = versionMatch ? versionMatch[1] : title;
	const nextVersion = versionMatch ? parseInt(versionMatch[2], 10) + 1 : 2;
	const suffix = ` v${nextVersion}`;

	if (base.length + suffix.length <= maxTitleLength) {
		return `${base}${suffix}`;
	}

	return `${base.slice(0, maxTitleLength - suffix.length)}${suffix}`;
}

// List user's chats
const listChats = createRoute({
	method: "get",
	path: "/",
	request: {
		query: z.object({
			organizationId: z.string().trim().min(1).optional(),
			projectId: z.string().trim().min(1).optional(),
			status: z.enum(["active", "archived"]).optional().default("active"),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						chats: z.array(chatSchema),
					}),
				},
			},
			description: "List of user's chats",
		},
	},
});

chats.openapi(listChats, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { organizationId, projectId, status } = c.req.valid("query");
	const orgFilter = await buildOrgHistoryFilter(
		tables.chat.organizationId,
		organizationId,
	);

	// Get user's chats with message counts in a single query
	const chatsWithCount = await db
		.select({
			id: tables.chat.id,
			title: tables.chat.title,
			model: tables.chat.model,
			status: tables.chat.status,
			webSearch: tables.chat.webSearch,
			pinned: tables.chat.pinned,
			comparisonEnabled: tables.chat.comparisonEnabled,
			shareId: tables.chatShare.id,
			sharedAt: tables.chatShare.createdAt,
			orgShares: sql<Array<{ id: string; organizationId: string }>>`COALESCE(
				(
					SELECT json_agg(json_build_object(
						'id', cs.id,
						'organizationId', cs.organization_id
					))
					FROM chat_share cs
					WHERE cs.chat_id = ${tables.chat.id}
						AND cs.organization_id IS NOT NULL
						AND cs.deleted_at IS NULL
				),
				'[]'::json
			)`,
			projectId: tables.chat.projectId,
			createdAt: tables.chat.createdAt,
			updatedAt: tables.chat.updatedAt,
			messageCount: count(tables.message.id),
		})
		.from(tables.chat)
		.leftJoin(tables.message, eq(tables.chat.id, tables.message.chatId))
		.leftJoin(
			tables.chatShare,
			and(
				eq(tables.chat.id, tables.chatShare.chatId),
				isNull(tables.chatShare.deletedAt),
				isNull(tables.chatShare.organizationId),
			),
		)
		.where(
			and(
				eq(tables.chat.userId, user.id),
				eq(tables.chat.status, status),
				isNull(tables.chat.parentChatId),
				orgFilter,
				projectId ? eq(tables.chat.projectId, projectId) : undefined,
			),
		)
		.groupBy(
			tables.chat.id,
			tables.chat.title,
			tables.chat.model,
			tables.chat.status,
			tables.chat.webSearch,
			tables.chat.pinned,
			tables.chat.comparisonEnabled,
			tables.chatShare.id,
			tables.chatShare.createdAt,
			tables.chat.projectId,
			tables.chat.createdAt,
			tables.chat.updatedAt,
		)
		.orderBy(desc(tables.chat.updatedAt));

	const formattedChats = chatsWithCount.map((chat) => ({
		id: chat.id,
		title: chat.title,
		model: chat.model,
		status: chat.status as "active" | "archived" | "deleted",
		webSearch: chat.webSearch ?? false,
		pinned: chat.pinned,
		comparisonEnabled: chat.comparisonEnabled ?? false,
		shareId: chat.shareId,
		sharedAt: chat.sharedAt?.toISOString() ?? null,
		orgShares: chat.orgShares ?? [],
		projectId: chat.projectId,
		createdAt: chat.createdAt.toISOString(),
		updatedAt: chat.updatedAt.toISOString(),
		messageCount: chat.messageCount,
	}));

	return c.json({ chats: formattedChats });
});

// Search user's chats by title or message content
const searchChats = createRoute({
	method: "get",
	path: "/search",
	request: {
		query: z.object({
			q: z.string().optional(),
			organizationId: z.string().trim().min(1).optional(),
			status: z.enum(["active", "archived"]).optional().default("active"),
			limit: z.coerce.number().min(1).max(100).default(50).optional(),
			offset: z.coerce.number().min(0).default(0).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						chats: z.array(chatSchema),
						total: z.number(),
					}),
				},
			},
			description: "Search user's chats",
		},
	},
});

chats.openapi(searchChats, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const {
		q = "",
		limit = 50,
		offset = 0,
		organizationId,
		status,
	} = c.req.valid("query");
	const search = q.trim();
	const orgFilter = await buildOrgHistoryFilter(
		tables.chat.organizationId,
		organizationId,
	);

	const searchCondition = search
		? or(
				ilike(tables.chat.title, `%${search}%`),
				sql`EXISTS (
					SELECT 1
					FROM ${tables.message}
					WHERE ${tables.message.chatId} = ${tables.chat.id}
						AND ${tables.message.content} ILIKE ${`%${search}%`}
				)`,
			)
		: undefined;

	const where = and(
		eq(tables.chat.userId, user.id),
		eq(tables.chat.status, status),
		isNull(tables.chat.parentChatId),
		orgFilter,
		searchCondition,
	);

	const [chatsWithCount, totalResult] = await Promise.all([
		db
			.select({
				id: tables.chat.id,
				title: tables.chat.title,
				model: tables.chat.model,
				status: tables.chat.status,
				webSearch: tables.chat.webSearch,
				pinned: tables.chat.pinned,
				comparisonEnabled: tables.chat.comparisonEnabled,
				shareId: tables.chatShare.id,
				sharedAt: tables.chatShare.createdAt,
				orgShares: sql<Array<{ id: string; organizationId: string }>>`COALESCE(
					(
						SELECT json_agg(json_build_object(
							'id', cs.id,
							'organizationId', cs.organization_id
						))
						FROM chat_share cs
						WHERE cs.chat_id = ${tables.chat.id}
							AND cs.organization_id IS NOT NULL
							AND cs.deleted_at IS NULL
					),
					'[]'::json
				)`,
				projectId: tables.chat.projectId,
				createdAt: tables.chat.createdAt,
				updatedAt: tables.chat.updatedAt,
				messageCount: count(tables.message.id),
			})
			.from(tables.chat)
			.leftJoin(tables.message, eq(tables.chat.id, tables.message.chatId))
			.leftJoin(
				tables.chatShare,
				and(
					eq(tables.chat.id, tables.chatShare.chatId),
					isNull(tables.chatShare.deletedAt),
					isNull(tables.chatShare.organizationId),
				),
			)
			.where(where)
			.groupBy(
				tables.chat.id,
				tables.chat.title,
				tables.chat.model,
				tables.chat.status,
				tables.chat.webSearch,
				tables.chat.pinned,
				tables.chat.comparisonEnabled,
				tables.chatShare.id,
				tables.chatShare.createdAt,
				tables.chat.projectId,
				tables.chat.createdAt,
				tables.chat.updatedAt,
			)
			.orderBy(desc(tables.chat.updatedAt))
			.limit(limit)
			.offset(offset),
		db
			.select({ count: sql<number>`COUNT(*)`.as("count") })
			.from(tables.chat)
			.where(where),
	]);

	const formattedChats = chatsWithCount.map((chat) => ({
		id: chat.id,
		title: chat.title,
		model: chat.model,
		status: chat.status as "active" | "archived" | "deleted",
		webSearch: chat.webSearch ?? false,
		pinned: chat.pinned,
		comparisonEnabled: chat.comparisonEnabled ?? false,
		shareId: chat.shareId,
		sharedAt: chat.sharedAt?.toISOString() ?? null,
		orgShares: chat.orgShares ?? [],
		projectId: chat.projectId,
		createdAt: chat.createdAt.toISOString(),
		updatedAt: chat.updatedAt.toISOString(),
		messageCount: chat.messageCount,
	}));

	return c.json({
		chats: formattedChats,
		total: Number(totalResult[0]?.count ?? 0),
	});
});

// Create new chat
const createChat = createRoute({
	method: "post",
	path: "/",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createChatSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						chat: chatSchema,
					}),
				},
			},
			description: "Chat created successfully",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Chat limit reached or validation error",
		},
	},
});

chats.openapi(createChat, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const body = c.req.valid("json");

	if (body.projectId) {
		const project = await db.query.chatProject.findFirst({
			where: { id: { eq: body.projectId } },
		});
		if (!project || project.userId !== user.id) {
			throw new HTTPException(400, { message: "Invalid projectId" });
		}
	}

	const [newChat] = await withChatLock(user.id, async (tx) => {
		let organizationId = body.organizationId ?? null;
		if (body.parentChatId) {
			const parentChat = await tx.query.chat.findFirst({
				where: {
					id: { eq: body.parentChatId },
					userId: { eq: user.id },
					status: { eq: "active" },
				},
			});
			if (!parentChat) {
				throw new HTTPException(400, { message: "Invalid parentChatId" });
			}
			if (parentChat.parentChatId !== null) {
				throw new HTTPException(400, { message: "Invalid parentChatId" });
			}
			organizationId = parentChat.organizationId;
			const [childCount] = await tx
				.select({ count: count() })
				.from(tables.chat)
				.where(
					and(
						eq(tables.chat.parentChatId, body.parentChatId),
						eq(tables.chat.status, "active"),
					),
				);

			if (childCount.count >= 2) {
				throw new HTTPException(400, {
					message: "Comparison panel limit reached",
				});
			}
		}

		// A child chat is checked against its parent's organization, the one stored.
		if (
			organizationId &&
			!(await getActiveUserOrganizationIds(user.id, tx)).includes(
				organizationId,
			)
		) {
			throw new HTTPException(403, {
				message: "You do not have access to this organization",
			});
		}

		// Check if user has reached the 3 chat limit (only for free users).
		// Child comparison chats (parentChatId set) are excluded — they don't
		// count against the quota since they're part of an existing session.
		if (!body.parentChatId) {
			await enforceActiveChatLimit(user.id, tx);
		}

		return await tx
			.insert(tables.chat)
			.values({
				title: body.title,
				model: body.model,
				userId: user.id,
				organizationId,
				webSearch: body.webSearch ?? false,
				comparisonEnabled: body.comparisonEnabled ?? false,
				parentChatId: body.parentChatId ?? null,
				projectId: body.projectId ?? null,
			})
			.returning();
	});

	// Comparison panels create child chats; only the root chat earns points.
	if (!newChat.parentChatId) {
		await awardLoungePoints(user.id, "chat_created");
	}

	return c.json(
		{
			chat: {
				id: newChat.id,
				title: newChat.title,
				model: newChat.model,
				status: newChat.status as "active" | "archived" | "deleted",
				webSearch: newChat.webSearch ?? false,
				pinned: newChat.pinned,
				comparisonEnabled: newChat.comparisonEnabled ?? false,
				shareId: null,
				sharedAt: null,
				orgShares: [],
				projectId: newChat.projectId,
				createdAt: newChat.createdAt.toISOString(),
				updatedAt: newChat.updatedAt.toISOString(),
				messageCount: 0,
			},
		},
		201,
	);
});

// Get chat with messages
const getChat = createRoute({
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
						chat: chatSchema,
						messages: z.array(messageSchema),
						comparisonChatIds: z.array(z.string()),
						savedComparisonChatIds: z.array(z.string()).optional(),
					}),
				},
			},
			description: "Chat with messages",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Chat not found",
		},
	},
});

chats.openapi(getChat, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.valid("param");

	// Get chat
	const [chat] = await db
		.select({
			id: tables.chat.id,
			title: tables.chat.title,
			model: tables.chat.model,
			status: tables.chat.status,
			webSearch: tables.chat.webSearch,
			pinned: tables.chat.pinned,
			comparisonEnabled: tables.chat.comparisonEnabled,
			projectId: tables.chat.projectId,
			createdAt: tables.chat.createdAt,
			updatedAt: tables.chat.updatedAt,
			shareId: tables.chatShare.id,
			sharedAt: tables.chatShare.createdAt,
			orgShares: sql<Array<{ id: string; organizationId: string }>>`COALESCE(
				(
					SELECT json_agg(json_build_object(
						'id', cs.id,
						'organizationId', cs.organization_id
					))
					FROM chat_share cs
					WHERE cs.chat_id = ${tables.chat.id}
						AND cs.organization_id IS NOT NULL
						AND cs.deleted_at IS NULL
				),
				'[]'::json
			)`,
		})
		.from(tables.chat)
		.leftJoin(
			tables.chatShare,
			and(
				eq(tables.chat.id, tables.chatShare.chatId),
				isNull(tables.chatShare.deletedAt),
				isNull(tables.chatShare.organizationId),
			),
		)
		.where(
			and(
				eq(tables.chat.id, id),
				eq(tables.chat.userId, user.id),
				eq(tables.chat.status, "active"),
			),
		);

	if (!chat) {
		return c.json({ message: "Chat not found" }, 404);
	}

	// Get messages and comparison child chat IDs in parallel
	const [messages, comparisonChats] = await Promise.all([
		db
			.select()
			.from(tables.message)
			.where(eq(tables.message.chatId, id))
			.orderBy(tables.message.sequence),
		db
			.select({ id: tables.chat.id })
			.from(tables.chat)
			.where(
				and(eq(tables.chat.parentChatId, id), eq(tables.chat.status, "active")),
			)
			.orderBy(asc(tables.chat.createdAt)),
	]);

	return c.json(
		{
			chat: {
				id: chat.id,
				title: chat.title,
				model: chat.model,
				status: chat.status as "active" | "archived" | "deleted",
				webSearch: chat.webSearch ?? false,
				pinned: chat.pinned,
				comparisonEnabled: chat.comparisonEnabled ?? false,
				shareId: chat.shareId,
				sharedAt: chat.sharedAt?.toISOString() ?? null,
				orgShares: chat.orgShares ?? [],
				projectId: chat.projectId,
				createdAt: chat.createdAt.toISOString(),
				updatedAt: chat.updatedAt.toISOString(),
				messageCount: messages.length,
			},
			messages: messages.map((message) => ({
				id: message.id,
				role: message.role as "user" | "assistant" | "system",
				content: message.content,
				images: message.images,
				audios: message.audios ?? null,
				documents: message.documents ?? null,
				reasoning: message.reasoning,
				tools: message.tools ?? null,
				sources: message.sources ?? null,
				metadata: toolHistoryMetadata(message.metadata),
				sequence: message.sequence,
				createdAt: message.createdAt.toISOString(),
			})),
			comparisonChatIds: chat.comparisonEnabled
				? comparisonChats.map((c) => c.id)
				: [],
			...(!chat.comparisonEnabled && comparisonChats.length > 0
				? { savedComparisonChatIds: comparisonChats.map((c) => c.id) }
				: {}),
		},
		200,
	);
});

// Update chat
const updateChat = createRoute({
	method: "patch",
	path: "/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateChatSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						chat: chatSchema,
					}),
				},
			},
			description: "Chat updated successfully",
		},
	},
});

chats.openapi(updateChat, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.valid("param");
	const body = c.req.valid("json");

	const [updatedChat] = await withChatLock(user.id, async (tx) => {
		const [existingChat] = await tx
			.select()
			.from(tables.chat)
			.where(and(eq(tables.chat.id, id), eq(tables.chat.userId, user.id)));

		if (!existingChat || existingChat.status === "deleted") {
			throw new HTTPException(404, { message: "Chat not found" });
		}

		if (
			body.status === "active" &&
			existingChat.status !== "active" &&
			existingChat.parentChatId === null
		) {
			await enforceActiveChatLimit(user.id, tx);
		}

		const updateValues = {
			...body,
			updatedAt:
				body.status === undefined ? sql`${tables.chat.updatedAt}` : new Date(),
		};

		return await tx
			.update(tables.chat)
			.set(updateValues)
			.where(eq(tables.chat.id, id))
			.returning();
	});

	const [messageCount, [activeShare], activeOrgShares] = await Promise.all([
		db
			.select({ count: count() })
			.from(tables.message)
			.where(eq(tables.message.chatId, id)),
		db
			.select({
				id: tables.chatShare.id,
				createdAt: tables.chatShare.createdAt,
			})
			.from(tables.chatShare)
			.where(
				and(
					eq(tables.chatShare.chatId, id),
					isNull(tables.chatShare.deletedAt),
					isNull(tables.chatShare.organizationId),
				),
			)
			.limit(1),
		db
			.select({
				id: tables.chatShare.id,
				organizationId: tables.chatShare.organizationId,
			})
			.from(tables.chatShare)
			.where(
				and(
					eq(tables.chatShare.chatId, id),
					isNull(tables.chatShare.deletedAt),
					isNotNull(tables.chatShare.organizationId),
				),
			),
	]);

	return c.json({
		chat: {
			id: updatedChat.id,
			title: updatedChat.title,
			model: updatedChat.model,
			status: updatedChat.status as "active" | "archived" | "deleted",
			webSearch: updatedChat.webSearch ?? false,
			pinned: updatedChat.pinned,
			comparisonEnabled: updatedChat.comparisonEnabled ?? false,
			shareId: activeShare?.id ?? null,
			sharedAt: activeShare?.createdAt.toISOString() ?? null,
			orgShares: activeOrgShares.filter(
				(r): r is { id: string; organizationId: string } =>
					r.organizationId !== null,
			),
			projectId: updatedChat.projectId,
			createdAt: updatedChat.createdAt.toISOString(),
			updatedAt: updatedChat.updatedAt.toISOString(),
			messageCount: messageCount[0].count,
		},
	});
});

const shareChat = createRoute({
	method: "post",
	path: "/{id}/share",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			required: true,
			content: {
				"application/json": {
					schema: shareChatSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						share: shareSchema,
					}),
				},
			},
			description:
				"Chat share snapshot. Reusing an existing share preserves its permissions; delete it and create a new share to change them.",
		},
	},
});

chats.openapi(shareChat, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const organizationId = body.organizationId ?? null;
	if (organizationId) {
		const hasAccess = await userHasOrganizationAccess(user.id, organizationId);
		if (!hasAccess) {
			throw new HTTPException(404, { message: "Organization not found" });
		}

		const [organization] = await db
			.select({
				id: tables.organization.id,
			})
			.from(tables.organization)
			.where(
				and(
					eq(tables.organization.id, organizationId),
					eq(tables.organization.status, "active"),
					eq(tables.organization.kind, "default"),
				),
			)
			.limit(1);

		if (!organization) {
			throw new HTTPException(404, { message: "Organization not found" });
		}
	}

	const [existingShare] = await db
		.select()
		.from(tables.chatShare)
		.where(
			and(
				eq(tables.chatShare.chatId, id),
				eq(tables.chatShare.userId, user.id),
				organizationId
					? eq(tables.chatShare.organizationId, organizationId)
					: isNull(tables.chatShare.organizationId),
				isNull(tables.chatShare.deletedAt),
			),
		)
		.limit(1);

	if (existingShare) {
		return c.json({
			share: {
				id: existingShare.id,
				allowDiscovery: existingShare.allowDiscovery,
				allowForking: existingShare.allowForking,
				url: organizationId
					? `/org/${organizationId}/chat/${existingShare.id}`
					: `/share/${existingShare.id}`,
				createdAt: existingShare.createdAt.toISOString(),
				organizationId,
			},
		});
	}

	const [chat] = await db
		.select()
		.from(tables.chat)
		.where(
			and(
				eq(tables.chat.id, id),
				eq(tables.chat.userId, user.id),
				eq(tables.chat.status, "active"),
			),
		)
		.limit(1);

	if (!chat) {
		throw new HTTPException(404, { message: "Chat not found" });
	}

	const messages = await db
		.select({
			id: tables.message.id,
			role: tables.message.role,
			content: tables.message.content,
			images: tables.message.images,
			audios: tables.message.audios,
			documents: tables.message.documents,
			reasoning: tables.message.reasoning,
			tools: tables.message.tools,
			sources: tables.message.sources,
			metadata: tables.message.metadata,
			sequence: tables.message.sequence,
			createdAt: tables.message.createdAt,
		})
		.from(tables.message)
		.where(eq(tables.message.chatId, id))
		.orderBy(tables.message.sequence);

	const [share] = await db
		.insert(tables.chatShare)
		.values({
			chatId: chat.id,
			organizationId,
			allowDiscovery: body.allowDiscovery,
			allowForking: body.allowForking,
			userId: user.id,
			title: chat.title,
			model: chat.model,
			messages: messages.map((message) => ({
				id: message.id,
				role: message.role,
				content: message.content,
				images: message.images,
				audios: message.audios,
				documents: message.documents,
				reasoning: message.reasoning,
				tools: message.tools,
				sources: message.sources,
				metadata: message.metadata,
				sequence: message.sequence,
				createdAt: message.createdAt.toISOString(),
			})),
		})
		.onConflictDoNothing()
		.returning();

	if (!share) {
		const [activeShare] = await db
			.select()
			.from(tables.chatShare)
			.where(
				and(
					eq(tables.chatShare.chatId, id),
					eq(tables.chatShare.userId, user.id),
					organizationId
						? eq(tables.chatShare.organizationId, organizationId)
						: isNull(tables.chatShare.organizationId),
					isNull(tables.chatShare.deletedAt),
				),
			)
			.limit(1);

		if (!activeShare) {
			throw new HTTPException(500, {
				message: "Failed to create share link",
			});
		}

		return c.json({
			share: {
				id: activeShare.id,
				allowDiscovery: activeShare.allowDiscovery,
				allowForking: activeShare.allowForking,
				url: organizationId
					? `/org/${organizationId}/chat/${activeShare.id}`
					: `/share/${activeShare.id}`,
				createdAt: activeShare.createdAt.toISOString(),
				organizationId,
			},
		});
	}

	return c.json({
		share: {
			id: share.id,
			allowDiscovery: share.allowDiscovery,
			allowForking: share.allowForking,
			url: organizationId
				? `/org/${organizationId}/chat/${share.id}`
				: `/share/${share.id}`,
			createdAt: share.createdAt.toISOString(),
			organizationId,
		},
	});
});

const deleteChatShare = createRoute({
	method: "delete",
	path: "/{id}/share",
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
			description: "Chat share deleted successfully.",
		},
	},
});

chats.openapi(deleteChatShare, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.valid("param");
	const deletedRows = await db
		.update(tables.chatShare)
		.set({
			deletedAt: new Date(),
			updatedAt: new Date(),
		})
		.where(
			and(
				eq(tables.chatShare.chatId, id),
				eq(tables.chatShare.userId, user.id),
				isNull(tables.chatShare.organizationId),
				isNull(tables.chatShare.deletedAt),
			),
		)
		.returning();

	if (deletedRows.length === 0) {
		throw new HTTPException(404, { message: "Share not found" });
	}

	return c.json({ message: "Share deleted successfully" });
});

const listOrgShares = createRoute({
	method: "get",
	path: "/org/{organizationId}/shares",
	request: {
		params: z.object({
			organizationId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						shares: z.array(orgShareListItemSchema),
					}),
				},
			},
			description: "Organization shared chat snapshots.",
		},
	},
});

chats.openapi(listOrgShares, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { organizationId } = c.req.valid("param");
	const hasAccess = await userHasOrganizationAccess(user.id, organizationId);
	if (!hasAccess) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	const rows = await db
		.select({
			id: tables.chatShare.id,
			title: tables.chatShare.title,
			model: tables.chatShare.model,
			createdAt: tables.chatShare.createdAt,
			updatedAt: tables.chatShare.updatedAt,
		})
		.from(tables.chatShare)
		.innerJoin(tables.chat, eq(tables.chatShare.chatId, tables.chat.id))
		.innerJoin(
			tables.organization,
			eq(tables.chatShare.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.chatShare.organizationId, organizationId),
				isNull(tables.chatShare.deletedAt),
				eq(tables.chat.status, "active"),
				eq(tables.organization.status, "active"),
				eq(tables.organization.kind, "default"),
			),
		)
		.orderBy(desc(tables.chatShare.updatedAt));

	return c.json({
		shares: rows.map((share) => ({
			id: share.id,
			title: share.title,
			model: share.model,
			createdAt: share.createdAt.toISOString(),
			updatedAt: share.updatedAt.toISOString(),
		})),
	});
});

const getOrgShare = createRoute({
	method: "get",
	path: "/org-share/{shareId}",
	request: {
		params: z.object({
			shareId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						share: orgShareSchema,
					}),
				},
			},
			description: "Organization shared chat snapshot.",
		},
	},
});

chats.openapi(getOrgShare, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { shareId } = c.req.valid("param");
	const [share] = await db
		.select({
			id: tables.chatShare.id,
			title: tables.chatShare.title,
			model: tables.chatShare.model,
			messages: tables.chatShare.messages,
			allowForking: tables.chatShare.allowForking,
			createdAt: tables.chatShare.createdAt,
			organizationId: tables.chatShare.organizationId,
		})
		.from(tables.chatShare)
		.innerJoin(tables.chat, eq(tables.chatShare.chatId, tables.chat.id))
		.innerJoin(
			tables.organization,
			eq(tables.chatShare.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.chatShare.id, shareId),
				isNull(tables.chatShare.deletedAt),
				isNotNull(tables.chatShare.organizationId),
				eq(tables.chat.status, "active"),
				eq(tables.organization.status, "active"),
				eq(tables.organization.kind, "default"),
			),
		)
		.limit(1);

	if (!share?.organizationId) {
		throw new HTTPException(404, { message: "Shared chat not found" });
	}

	const hasAccess = await userHasOrganizationAccess(
		user.id,
		share.organizationId,
	);
	if (!hasAccess) {
		throw new HTTPException(404, { message: "Shared chat not found" });
	}

	const messages = sharedMessageSnapshotSchema
		.parse(share.messages)
		.map((message) => ({ ...message, sources: message.sources ?? null }));

	return c.json({
		share: {
			id: share.id,
			title: share.title,
			model: share.model,
			allowForking: share.allowForking,
			createdAt: share.createdAt.toISOString(),
			messages,
		},
	});
});

const deleteOrgShare = createRoute({
	method: "delete",
	path: "/org-share/{shareId}",
	request: {
		params: z.object({
			shareId: z.string(),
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
			description: "Organization share deleted successfully.",
		},
	},
});

chats.openapi(deleteOrgShare, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { shareId } = c.req.valid("param");
	const [share] = await db
		.select({
			organizationId: tables.chatShare.organizationId,
		})
		.from(tables.chatShare)
		.where(
			and(
				eq(tables.chatShare.id, shareId),
				eq(tables.chatShare.userId, user.id),
				isNull(tables.chatShare.deletedAt),
				isNotNull(tables.chatShare.organizationId),
			),
		)
		.limit(1);

	if (!share?.organizationId) {
		throw new HTTPException(404, { message: "Share not found" });
	}

	const hasAccess = await userHasOrganizationAccess(
		user.id,
		share.organizationId,
	);
	if (!hasAccess) {
		throw new HTTPException(404, { message: "Share not found" });
	}

	const deletedRows = await db
		.update(tables.chatShare)
		.set({
			deletedAt: new Date(),
			updatedAt: new Date(),
		})
		.where(
			and(
				eq(tables.chatShare.id, shareId),
				eq(tables.chatShare.userId, user.id),
				isNull(tables.chatShare.deletedAt),
				isNotNull(tables.chatShare.organizationId),
			),
		)
		.returning();

	if (deletedRows.length === 0) {
		throw new HTTPException(404, { message: "Share not found" });
	}

	return c.json({ message: "Share deleted successfully" });
});

const forkSharedChat = createRoute({
	method: "post",
	path: "/share/{shareId}/fork",
	request: {
		params: z.object({
			shareId: z.string(),
		}),
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: forkChatResponseSchema,
				},
			},
			description: "Shared chat forked successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Chat limit reached or validation error.",
		},
		403: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "The owner has not allowed forks.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Shared chat not found.",
		},
	},
});

chats.openapi(forkSharedChat, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { shareId } = c.req.valid("param");
	const [share] = await db
		.select({
			id: tables.chatShare.id,
			title: tables.chatShare.title,
			model: tables.chatShare.model,
			messages: tables.chatShare.messages,
			allowForking: tables.chatShare.allowForking,
			organizationId: tables.chatShare.organizationId,
		})
		.from(tables.chatShare)
		.innerJoin(tables.chat, eq(tables.chatShare.chatId, tables.chat.id))
		.leftJoin(
			tables.organization,
			eq(tables.chatShare.organizationId, tables.organization.id),
		)
		.where(
			and(
				eq(tables.chatShare.id, shareId),
				isNull(tables.chatShare.deletedAt),
				eq(tables.chat.status, "active"),
				// Org shares follow the same lifecycle as getOrgShare.
				or(
					isNull(tables.chatShare.organizationId),
					and(
						eq(tables.organization.status, "active"),
						eq(tables.organization.kind, "default"),
					),
				),
			),
		)
		.limit(1);

	if (!share) {
		return c.json({ message: "Shared chat not found" }, 404);
	}

	if (share.organizationId) {
		const hasAccess = await userHasOrganizationAccess(
			user.id,
			share.organizationId,
		);
		if (!hasAccess) {
			return c.json({ message: "Shared chat not found" }, 404);
		}
	}

	if (!share.allowForking) {
		throw new HTTPException(403, {
			message: "The owner has not allowed forks of this share",
		});
	}

	const messages = sharedMessageSnapshotSchema.parse(share.messages);
	const newChat = await withChatLock(user.id, async (tx) => {
		await enforceActiveChatLimit(user.id, tx);
		const [createdChat] = await tx
			.insert(tables.chat)
			.values({
				title: share.title,
				model: share.model,
				userId: user.id,
				webSearch: false,
			})
			.returning();

		if (messages.length > 0) {
			await tx.insert(tables.message).values(
				messages.map((message) => ({
					chatId: createdChat.id,
					role: message.role,
					content: message.content,
					images: message.images,
					audios: message.audios ?? null,
					documents: message.documents ?? null,
					reasoning: message.reasoning,
					tools: copyToolHistory(message.tools),
					sources: message.sources ?? null,
					metadata: message.metadata ?? null,
					sequence: message.sequence,
				})),
			);
		}

		return createdChat;
	});

	return c.json(
		{
			chat: {
				id: newChat.id,
			},
		},
		201,
	);
});

const forkChat = createRoute({
	method: "post",
	path: "/{id}/fork",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: forkChatResponseSchema,
				},
			},
			description: "Chat forked successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Chat limit reached or validation error.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Chat not found.",
		},
	},
});

type ChatForkSource = Pick<
	typeof tables.chat.$inferSelect,
	"id" | "title" | "model" | "webSearch" | "organizationId" | "projectId"
>;
async function copyConversation(
	tx: ChatTransaction,
	chat: ChatForkSource,
	userId: string,
	throughSequence?: number,
) {
	if (
		chat.organizationId &&
		!(await getActiveUserOrganizationIds(userId, tx)).includes(
			chat.organizationId,
		)
	) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const messages = await tx
		.select({
			role: tables.message.role,
			content: tables.message.content,
			images: tables.message.images,
			audios: tables.message.audios,
			documents: tables.message.documents,
			reasoning: tables.message.reasoning,
			tools: tables.message.tools,
			sources: tables.message.sources,
			metadata: tables.message.metadata,
			sequence: tables.message.sequence,
		})
		.from(tables.message)
		.where(
			and(
				eq(tables.message.chatId, chat.id),
				throughSequence === undefined
					? undefined
					: lte(tables.message.sequence, throughSequence),
			),
		)
		.orderBy(asc(tables.message.sequence))
		.for("update");

	const [createdChat] = await tx
		.insert(tables.chat)
		.values({
			title: getForkedChatTitle(chat.title),
			organizationId: chat.organizationId,
			model: chat.model,
			userId,
			webSearch: chat.webSearch ?? false,
			projectId: chat.projectId,
		})
		.returning();

	if (messages.length > 0) {
		await tx.insert(tables.message).values(
			messages.map((message) => ({
				...message,
				tools: copyToolHistory(message.tools),
				chatId: createdChat.id,
			})),
		);
	}

	return createdChat;
}

chats.openapi(forkChat, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.valid("param");
	const [chat] = await db
		.select({
			id: tables.chat.id,
			title: tables.chat.title,
			model: tables.chat.model,
			webSearch: tables.chat.webSearch,
			organizationId: tables.chat.organizationId,
			projectId: tables.chat.projectId,
		})
		.from(tables.chat)
		.where(
			and(
				eq(tables.chat.id, id),
				eq(tables.chat.userId, user.id),
				eq(tables.chat.status, "active"),
			),
		)
		.limit(1);

	if (!chat) {
		return c.json({ message: "Chat not found" }, 404);
	}

	const newChat = await withChatLock(user.id, async (tx) => {
		await enforceActiveChatLimit(user.id, tx);
		return await copyConversation(tx, chat, user.id);
	});

	return c.json(
		{
			chat: {
				id: newChat.id,
			},
		},
		201,
	);
});

// Delete chat
const deleteChat = createRoute({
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
			description: "Chat deleted successfully",
		},
	},
});

chats.openapi(deleteChat, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.valid("param");

	// Verify ownership
	const [existingChat] = await db
		.select()
		.from(tables.chat)
		.where(and(eq(tables.chat.id, id), eq(tables.chat.userId, user.id)));

	if (!existingChat) {
		throw new HTTPException(404, { message: "Chat not found" });
	}

	// Delete the chat (messages will be automatically deleted due to CASCADE foreign key)
	const deletedRows = await db
		.delete(tables.chat)
		.where(eq(tables.chat.id, id))
		.returning();

	if (deletedRows.length === 0) {
		throw new HTTPException(404, {
			message: "Chat not found or already deleted",
		});
	}

	return c.json({ message: "Chat deleted successfully" });
});

// Add message to chat
const addMessage = createRoute({
	method: "post",
	path: "/{id}/messages",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createMessageSchema,
				},
			},
		},
	},
	responses: {
		409: {
			description: "The prompt changed or the message id is unavailable",
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
		},
		201: {
			content: {
				"application/json": {
					schema: z.object({
						message: messageSchema,
						comparisonEnabled: z.boolean(),
					}),
				},
			},
			description: "Message added successfully",
		},
	},
});

chats.openapi(addMessage, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id } = c.req.valid("param");
	const body = c.req.valid("json");

	const result = await withChatLock(user.id, async (tx) => {
		const [chat] = await tx
			.update(tables.chat)
			.set({ updatedAt: new Date() })
			.where(
				and(
					eq(tables.chat.id, id),
					eq(tables.chat.userId, user.id),
					eq(tables.chat.status, "active"),
				),
			)
			.returning({
				parentChatId: tables.chat.parentChatId,
				comparisonEnabled: tables.chat.comparisonEnabled,
			});
		if (!chat) {
			throw new HTTPException(404, { message: "Chat not found" });
		}

		if (body.role === "user" && chat.parentChatId) {
			const parent = await tx.query.chat.findFirst({
				columns: { comparisonEnabled: true },
				where: { id: chat.parentChatId, userId: user.id, status: "active" },
			});
			if (!parent?.comparisonEnabled) {
				throw new HTTPException(409, {
					message:
						"Comparison is off. Reopen the main chat and enable Compare before sending to this panel.",
				});
			}
		}
		if (body.role === "assistant") {
			const [existing] = body.id
				? await tx
						.select({
							id: tables.message.id,
							sequence: tables.message.sequence,
							tools: tables.message.tools,
							metadata: tables.message.metadata,
						})
						.from(tables.message)
						.where(
							and(
								eq(tables.message.id, body.id),
								eq(tables.message.chatId, id),
								eq(tables.message.role, "assistant"),
							),
						)
						.for("update")
				: [];
			if (body.replyToId || !existing) {
				const [prompt] = await tx
					.select({
						id: tables.message.id,
						metadata: tables.message.metadata,
					})
					.from(tables.message)
					.where(
						and(
							eq(tables.message.chatId, id),
							eq(tables.message.role, "user"),
							existing
								? lt(tables.message.sequence, existing.sequence)
								: undefined,
						),
					)
					.orderBy(desc(tables.message.sequence))
					.limit(1);
				const mustMatchPrompt =
					body.replyToId !== undefined ||
					prompt?.metadata?.revisedPrompt === true;
				if (mustMatchPrompt && prompt?.id !== body.replyToId) {
					throw new HTTPException(409, {
						message: "The prompt changed before the reply was saved",
					});
				}
			}
			if (existing) {
				if (
					existing.metadata?.toolClaims &&
					toolHistoryMetadata(existing.metadata)?.toolContinuation === false
				) {
					throw new HTTPException(409, {
						message:
							"A connector is still finishing this reply. Reopen the chat to continue.",
					});
				}
				const [saved] = await tx
					.update(tables.message)
					.set({
						content: body.content,
						images: body.images,
						audios: body.audios,
						documents: body.documents,
						reasoning: body.reasoning,
						tools: preserveAnsweredToolCalls(existing.tools, body.tools),
						sources: body.sources,
						metadata: body.metadata && {
							...(typeof existing.metadata?.toolContinuation === "boolean" && {
								toolContinuation: existing.metadata.toolContinuation,
							}),
							...body.metadata,
							...(existing.metadata?.usage && !body.metadata.usage
								? { usage: existing.metadata.usage }
								: {}),
							...(existing.metadata?.movedToolHistory === true && {
								movedToolHistory: true,
							}),
						},
					})
					.where(eq(tables.message.id, existing.id))
					.returning();
				return {
					newMessage: saved,
					comparisonEnabled: chat.comparisonEnabled,
				};
			}
		}

		// Check if user has unlimited access via API key
		const isUnlimited = await hasActiveApiKey(user.id, tx);

		// For free users, enforce the 1 prompt/answer limit per chat
		if (!isUnlimited) {
			const messageCount = await tx
				.select({ count: count() })
				.from(tables.message)
				.where(eq(tables.message.chatId, id));

			// If there are already 2 messages (1 user + 1 assistant), don't allow more
			if (messageCount[0].count >= 2) {
				throw new HTTPException(400, {
					message: "MESSAGE_LIMIT_REACHED",
				});
			}
		}

		// Get next sequence number
		const lastMessage = await tx
			.select({ sequence: tables.message.sequence })
			.from(tables.message)
			.where(eq(tables.message.chatId, id))
			.orderBy(desc(tables.message.sequence))
			.limit(1);

		const nextSequence = (lastMessage[0]?.sequence ?? 0) + 1;

		const [inserted] = await tx
			.insert(tables.message)
			.values({
				id: body.role === "assistant" ? body.id : undefined,
				chatId: id,
				role: body.role,
				content: body.content ?? null,
				images: body.images ?? null,
				audios: body.audios ?? null,
				documents: body.documents ?? null,
				reasoning: body.reasoning ?? null,
				tools: body.tools ?? null,
				sources: body.sources ?? null,
				metadata: body.metadata ?? null,
				sequence: nextSequence,
			})
			.onConflictDoNothing({ target: tables.message.id })
			.returning();
		if (!inserted) {
			throw new HTTPException(409, {
				message: "Message id belongs to another chat",
			});
		}
		return {
			newMessage: inserted,
			comparisonEnabled: chat.comparisonEnabled,
		};
	});

	const { newMessage, comparisonEnabled } = result;
	if (body.role === "user") {
		await awardLoungePoints(user.id, "chat_message");
	}

	return c.json(
		{
			comparisonEnabled,
			message: {
				id: newMessage.id,
				role: newMessage.role as "user" | "assistant" | "system",
				content: newMessage.content,
				images: newMessage.images,
				audios: newMessage.audios ?? null,
				reasoning: newMessage.reasoning,
				tools: newMessage.tools ?? null,
				sources: newMessage.sources ?? null,
				metadata: newMessage.metadata ?? null,
				sequence: newMessage.sequence,
				createdAt: newMessage.createdAt.toISOString(),
			},
		},
		201,
	);
});

const updateMessage = createRoute({
	method: "patch",
	path: "/{id}/messages/{messageId}",
	request: {
		params: z.object({
			id: z.string(),
			messageId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateMessageSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: messageSchema,
						previousChatId: z.string().optional(),
					}),
				},
			},
			description: "Message updated successfully",
		},
	},
});

chats.openapi(updateMessage, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id, messageId } = c.req.valid("param");
	const input = c.req.valid("json");
	const body = "revision" in input ? input.revision : input;

	const { updatedMessage, previousChatId } = await withChatLock(
		user.id,
		async (tx) => {
			const [message] = await tx
				.select({
					id: tables.message.id,
					role: tables.message.role,
					sequence: tables.message.sequence,
					chat: tables.chat,
					metadata: tables.message.metadata,
				})
				.from(tables.message)
				.innerJoin(tables.chat, eq(tables.message.chatId, tables.chat.id))
				.where(
					and(
						eq(tables.chat.id, id),
						eq(tables.chat.userId, user.id),
						eq(tables.chat.status, "active"),
						eq(tables.message.id, messageId),
					),
				)
				.limit(1)
				.for("update");

			if (!message) {
				throw new HTTPException(404, { message: "Message not found" });
			}

			if (message.role !== "user") {
				throw new HTTPException(400, {
					message: "Only user messages can be edited",
				});
			}

			if (!("revision" in input) && message.metadata?.revisedPrompt === true) {
				throw new HTTPException(409, {
					message:
						"This prompt was revised. Update Lounge before editing it again.",
				});
			}

			const later = and(
				eq(tables.message.chatId, id),
				gt(tables.message.sequence, message.sequence),
			);
			let previousChatId: string | undefined;
			const [reply] = await tx
				.select({ id: tables.message.id })
				.from(tables.message)
				.where(later)
				.limit(1);
			if (reply) {
				await enforceActiveChatLimit(user.id, tx);
				previousChatId = (
					await copyConversation(tx, message.chat, user.id, message.sequence)
				).id;
				await tx
					.update(tables.message)
					.set({
						chatId: previousChatId,
						metadata: sql`CASE WHEN ${tables.message.tools} IS NOT NULL THEN coalesce(${tables.message.metadata}, '{}'::jsonb) || '{"movedToolHistory":true}'::jsonb ELSE ${tables.message.metadata} END`,
					})
					.where(later);
			}

			const [updated] = await tx
				.update(tables.message)
				.set({
					id: crypto.randomUUID(),
					content: body.content ?? null,
					images: body.images ?? null,
					audios: body.audios ?? null,
					reasoning: null,
					tools: null,
					sources: null,
					metadata: "revision" in input ? { revisedPrompt: true } : null,
					updatedAt: new Date(),
				})
				.where(eq(tables.message.id, messageId))
				.returning();

			await tx
				.update(tables.chat)
				.set({ updatedAt: new Date() })
				.where(eq(tables.chat.id, id));

			return { updatedMessage: updated, previousChatId };
		},
	);

	return c.json({
		previousChatId,
		message: {
			id: updatedMessage.id,
			role: updatedMessage.role as "user" | "assistant" | "system",
			content: updatedMessage.content,
			images: updatedMessage.images,
			audios: updatedMessage.audios,
			reasoning: updatedMessage.reasoning,
			tools: updatedMessage.tools ?? null,
			sources: updatedMessage.sources ?? null,
			metadata: updatedMessage.metadata ?? null,
			sequence: updatedMessage.sequence,
			createdAt: updatedMessage.createdAt.toISOString(),
		},
	});
});

export { chats };
