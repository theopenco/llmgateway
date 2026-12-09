import { Hono } from "hono";

import { exceedsJsonDepth, JSON_TOO_DEEP_MESSAGE } from "@/lib/json-depth.js";

import {
	includesEncryptedReasoning,
	pageItems,
	toListItem,
} from "./item-list.js";
import {
	authenticateStoredResponseRequest,
	conversationFull,
	conversationNotFound,
	invalidQuery,
} from "./responses.js";
import {
	conversationCreateSchema,
	conversationItemsCreateSchema,
	conversationUpdateSchema,
	formatValidationError,
} from "./schemas.js";
import {
	appendConversationItems,
	createConversation,
	deleteConversation,
	deleteConversationItem,
	getConversation,
	getConversationItems,
	updateConversationMetadata,
	type Conversation,
	type ConversationItem,
} from "./tools/conversation-state.js";
import { resolveItemReferences } from "./tools/response-state.js";

import type { ServerTypes } from "@/vars.js";
import type { z } from "@hono/zod-openapi";
import type { Context } from "hono";

/**
 * OpenAI's Conversations API. Conversations live in the Responses storage,
 * scoped to the key's project, and are read and written like stored
 * responses: regular keys only, IP rules apply. They generate no usage.
 */
export const conversations = new Hono<ServerTypes>();

function conversationObject(conversation: Conversation) {
	return {
		id: conversation.id,
		object: "conversation",
		created_at: conversation.created_at,
		metadata: conversation.metadata,
	};
}

function itemsList(c: Context<ServerTypes>, items: ConversationItem[]) {
	const includeEncryptedReasoning = includesEncryptedReasoning(c);
	const data = items.map(({ id, item }) =>
		toListItem(item, id, includeEncryptedReasoning),
	);
	return {
		object: "list" as const,
		data,
		first_id: (data[0]?.id as string | undefined) ?? null,
		last_id: (data.at(-1)?.id as string | undefined) ?? null,
		has_more: false,
	};
}

function zdrConflict(c: Context<ServerTypes>) {
	return c.json(
		{
			error: {
				message:
					"Conversations are unavailable while zero data retention is active.",
				type: "invalid_request_error",
				code: "zdr_storage_conflict",
			},
		},
		400,
	);
}

/** Parse and validate a JSON body; an empty body reads as `{}`. */
async function readBody<T extends z.ZodTypeAny>(
	c: Context<ServerTypes>,
	schema: T,
): Promise<{ data: z.output<T> } | { error: Response }> {
	const text = await c.req.text();
	let raw: unknown = {};
	if (text.trim()) {
		try {
			raw = JSON.parse(text);
		} catch {
			return {
				error: c.json(
					{
						error: {
							message: "Invalid JSON in request body",
							type: "invalid_request_error",
							code: "invalid_json",
						},
					},
					400,
				),
			};
		}
	}
	// Items are stored with JSON.stringify, which overflows on deep nesting.
	if (exceedsJsonDepth(raw)) {
		return { error: invalidQuery(c, JSON_TOO_DEEP_MESSAGE) };
	}
	const validation = schema.safeParse(raw);
	if (!validation.success) {
		return {
			error: invalidQuery(
				c,
				`Invalid request: ${formatValidationError(validation.error)}`,
			),
		};
	}
	return { data: validation.data };
}

/** POST /v1/conversations - Create a conversation. */
conversations.post("/", async (c) => {
	const auth = await authenticateStoredResponseRequest(c);
	if ("error" in auth) {
		return auth.error;
	}
	if (auth.zeroDataRetention) {
		return zdrConflict(c);
	}
	const body = await readBody(c, conversationCreateSchema);
	if ("error" in body) {
		return body.error;
	}
	// From the item store only: conversation routes never read the log table,
	// so a reference to an output stored only in a legacy log row is dropped.
	const items = await resolveItemReferences(body.data.items, auth.projectId, {
		legacyFallback: false,
	});
	const { conversation } = await createConversation(
		auth.projectId,
		body.data.metadata,
		items,
	);
	return c.json(conversationObject(conversation));
});

/** GET /v1/conversations/:conversation_id - Retrieve a conversation. */
conversations.get("/:conversation_id", async (c) => {
	const auth = await authenticateStoredResponseRequest(c);
	if ("error" in auth) {
		return auth.error;
	}
	const conversationId = c.req.param("conversation_id");
	const conversation = await getConversation(auth.projectId, conversationId);
	if (!conversation) {
		return conversationNotFound(c, conversationId);
	}
	return c.json(conversationObject(conversation));
});

/** POST /v1/conversations/:conversation_id - Replace a conversation's metadata. */
conversations.post("/:conversation_id", async (c) => {
	const auth = await authenticateStoredResponseRequest(c);
	if ("error" in auth) {
		return auth.error;
	}
	const body = await readBody(c, conversationUpdateSchema);
	if ("error" in body) {
		return body.error;
	}
	const conversationId = c.req.param("conversation_id");
	const conversation = await updateConversationMetadata(
		auth.projectId,
		conversationId,
		body.data.metadata,
	);
	if (!conversation) {
		return conversationNotFound(c, conversationId);
	}
	return c.json(conversationObject(conversation));
});

/** DELETE /v1/conversations/:conversation_id - Delete a conversation. */
conversations.delete("/:conversation_id", async (c) => {
	const auth = await authenticateStoredResponseRequest(c);
	if ("error" in auth) {
		return auth.error;
	}
	const conversationId = c.req.param("conversation_id");
	if (!(await deleteConversation(auth.projectId, conversationId))) {
		return conversationNotFound(c, conversationId);
	}
	return c.json({
		id: conversationId,
		object: "conversation.deleted",
		deleted: true,
	});
});

/** GET /v1/conversations/:conversation_id/items - List a conversation's items. */
conversations.get("/:conversation_id/items", async (c) => {
	const auth = await authenticateStoredResponseRequest(c);
	if ("error" in auth) {
		return auth.error;
	}
	const conversationId = c.req.param("conversation_id");
	const items = await getConversationItems(auth.projectId, conversationId);
	if (!items) {
		return conversationNotFound(c, conversationId);
	}
	const page = pageItems(
		c,
		itemsList(c, items).data,
		(after) => `No item '${after}' in this conversation`,
	);
	if ("error" in page) {
		return invalidQuery(c, page.error);
	}
	return c.json(page);
});

/** POST /v1/conversations/:conversation_id/items - Add items. */
conversations.post("/:conversation_id/items", async (c) => {
	const auth = await authenticateStoredResponseRequest(c);
	if ("error" in auth) {
		return auth.error;
	}
	if (auth.zeroDataRetention) {
		return zdrConflict(c);
	}
	const body = await readBody(c, conversationItemsCreateSchema);
	if ("error" in body) {
		return body.error;
	}
	const conversationId = c.req.param("conversation_id");
	const items = await resolveItemReferences(body.data.items, auth.projectId, {
		legacyFallback: false,
	});
	// Caller content: stored by content hash, whatever ids it carries.
	const appended = await appendConversationItems(
		auth.projectId,
		conversationId,
		items.map((item) => ({ item, generated: false })),
	);
	if (appended.result === "missing") {
		return conversationNotFound(c, conversationId);
	}
	if (appended.result === "full") {
		return conversationFull(c, conversationId);
	}
	return c.json(itemsList(c, appended.items));
});

/** GET /v1/conversations/:conversation_id/items/:item_id - Retrieve an item. */
conversations.get("/:conversation_id/items/:item_id", async (c) => {
	const auth = await authenticateStoredResponseRequest(c);
	if ("error" in auth) {
		return auth.error;
	}
	const conversationId = c.req.param("conversation_id");
	const items = await getConversationItems(auth.projectId, conversationId);
	if (!items) {
		return conversationNotFound(c, conversationId);
	}
	const itemId = c.req.param("item_id");
	const match = items.find((entry) => entry.id === itemId);
	if (!match) {
		return itemNotFound(c, itemId);
	}
	return c.json(
		toListItem(match.item, match.id, includesEncryptedReasoning(c)),
	);
});

/**
 * DELETE /v1/conversations/:conversation_id/items/:item_id - Remove an item;
 * answers with the conversation.
 */
conversations.delete("/:conversation_id/items/:item_id", async (c) => {
	const auth = await authenticateStoredResponseRequest(c);
	if ("error" in auth) {
		return auth.error;
	}
	const conversationId = c.req.param("conversation_id");
	const conversation = await getConversation(auth.projectId, conversationId);
	if (!conversation) {
		return conversationNotFound(c, conversationId);
	}
	const itemId = c.req.param("item_id");
	if (!(await deleteConversationItem(auth.projectId, conversationId, itemId))) {
		return itemNotFound(c, itemId);
	}
	return c.json(conversationObject(conversation));
});

function itemNotFound(c: Context<ServerTypes>, itemId: string) {
	return c.json(
		{
			error: {
				message: `Item '${itemId}' not found in this conversation`,
				type: "invalid_request_error",
				code: "item_not_found",
			},
		},
		404,
	);
}
