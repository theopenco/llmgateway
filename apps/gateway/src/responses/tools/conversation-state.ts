import { shortid } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	itemRefFor,
	itemStorageKey,
	RESPONSES_STORAGE_KEY_PREFIX,
	RESPONSES_TTL_SECONDS,
} from "./response-state.js";
import {
	getResponsesStorage,
	type ListAppendResult,
} from "./response-storage.js";

/**
 * Most items a conversation holds. Every turn sends the whole conversation to
 * the model, so this is far beyond any context window; an append past it is
 * refused rather than truncated.
 */
export const CONVERSATION_MAX_ITEMS = 1_000;

export interface Conversation {
	id: string;
	created_at: number;
	metadata: Record<string, string>;
}

/** A conversation item: the stored item and its id in the conversation. */
export interface ConversationItem {
	id: string;
	item: unknown;
}

type ConversationRecord = Omit<Conversation, "id">;

/**
 * An entry of a conversation's item list. Items are kept once in the shared
 * item store under `ref`; `id` is the item's id within the conversation.
 */
interface ItemEntry {
	id: string;
	ref: string;
}

function conversationKey(projectId: string, conversationId: string): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}conv:${projectId}:${conversationId}`;
}

function conversationItemsKey(
	projectId: string,
	conversationId: string,
): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}conv-items:${projectId}:${conversationId}`;
}

export async function createConversation(
	projectId: string,
	metadata: Record<string, string>,
	items: unknown[],
): Promise<{ conversation: Conversation; items: ConversationItem[] }> {
	const id = `conv_${shortid(24)}`;
	const record: ConversationRecord = {
		created_at: Math.floor(Date.now() / 1000),
		metadata,
	};
	await getResponsesStorage().set(
		conversationKey(projectId, id),
		JSON.stringify(record),
		RESPONSES_TTL_SECONDS,
	);
	const appended = await appendConversationItems(projectId, id, items, []);
	if (appended.result !== "appended") {
		throw new Error(
			`Could not add the conversation's items: ${appended.result}`,
		);
	}
	return { conversation: { id, ...record }, items: appended.items };
}

/**
 * The conversation, or null when it is unknown. Refreshes the TTL of the
 * conversation and of its items.
 */
export async function getConversation(
	projectId: string,
	conversationId: string,
): Promise<Conversation | null> {
	const storage = getResponsesStorage();
	const key = conversationKey(projectId, conversationId);
	const raw = await storage.get(key);
	if (!raw) {
		return null;
	}
	const entries = await readEntries(projectId, conversationId);
	await touchConversation(
		projectId,
		conversationId,
		entries.map(({ entry }) => itemStorageKey(projectId, entry.ref)),
	);
	return { id: conversationId, ...(JSON.parse(raw) as ConversationRecord) };
}

/** Replace a conversation's metadata; null when the conversation is unknown. */
export async function updateConversationMetadata(
	projectId: string,
	conversationId: string,
	metadata: Record<string, string>,
): Promise<Conversation | null> {
	const existing = await getConversation(projectId, conversationId);
	if (!existing) {
		return null;
	}
	const record: ConversationRecord = {
		created_at: existing.created_at,
		metadata,
	};
	// Only while it exists, so a concurrent delete is not undone.
	const written = await getResponsesStorage().setIfPresent(
		conversationKey(projectId, conversationId),
		JSON.stringify(record),
		RESPONSES_TTL_SECONDS,
	);
	return written ? { id: conversationId, ...record } : null;
}

/**
 * Delete a conversation and its item list. Returns false when there is none.
 * Its items stay in the item store until they expire, since stored responses
 * reference them too.
 */
export async function deleteConversation(
	projectId: string,
	conversationId: string,
): Promise<boolean> {
	const storage = getResponsesStorage();
	const key = conversationKey(projectId, conversationId);
	if (!(await storage.get(key))) {
		return false;
	}
	await storage.delete([key, conversationItemsKey(projectId, conversationId)]);
	return true;
}

async function readEntries(
	projectId: string,
	conversationId: string,
): Promise<{ raw: string; entry: ItemEntry }[]> {
	const list = await getResponsesStorage().getList(
		conversationItemsKey(projectId, conversationId),
	);
	return list.map((raw) => ({ raw, entry: JSON.parse(raw) as ItemEntry }));
}

/**
 * A conversation's items, oldest first, or null when the conversation is
 * unknown. Refreshes the TTL of the conversation and of its items.
 */
export async function getConversationItems(
	projectId: string,
	conversationId: string,
): Promise<ConversationItem[] | null> {
	const storage = getResponsesStorage();
	const key = conversationKey(projectId, conversationId);
	if (!(await storage.get(key))) {
		return null;
	}
	const entries = await readEntries(projectId, conversationId);
	const itemKeys = [
		...new Set(
			entries.map(({ entry }) => itemStorageKey(projectId, entry.ref)),
		),
	];
	const values = await storage.getMany(itemKeys);
	const itemsByKey = new Map<string, unknown>();
	itemKeys.forEach((itemKey, index) => {
		const value = values[index];
		if (value !== null && value !== undefined) {
			itemsByKey.set(itemKey, JSON.parse(value));
		}
	});
	await touchConversation(projectId, conversationId, itemKeys);

	return entries.flatMap(({ entry }) => {
		const itemKey = itemStorageKey(projectId, entry.ref);
		if (!itemsByKey.has(itemKey)) {
			// The storage backend may evict keys under memory pressure; degrade
			// by dropping the item, like stored responses do.
			logger.warn("Conversation item missing from storage", {
				conversationId,
				projectId,
				ref: entry.ref,
			});
			return [];
		}
		return [{ id: entry.id, item: itemsByKey.get(itemKey) }];
	});
}

function newItemId(item: unknown): string {
	const type =
		item && typeof item === "object"
			? ((item as { type?: unknown }).type ?? "message")
			: "message";
	return `${type === "message" ? "msg" : "item"}_${shortid(24)}`;
}

/**
 * Append items to a conversation in one atomic step. An item keeps its own id
 * unless the conversation already has it; id-less items get a new one.
 * `existingIds` are the ids the conversation is known to hold.
 */
export async function appendConversationItems(
	projectId: string,
	conversationId: string,
	items: unknown[],
	existingIds: Iterable<string>,
): Promise<{ result: ListAppendResult; items: ConversationItem[] }> {
	const taken = new Set(existingIds);
	const itemEntries = new Map<string, string>();
	const added: ConversationItem[] = [];
	const entries = items.map((item) => {
		const ref = itemRefFor(item);
		itemEntries.set(itemStorageKey(projectId, ref), JSON.stringify(item));
		const ownId =
			item && typeof item === "object"
				? (item as { id?: unknown; type?: unknown })
				: undefined;
		let id =
			typeof ownId?.id === "string" &&
			ownId.id &&
			ownId.type !== "item_reference"
				? ownId.id
				: newItemId(item);
		if (taken.has(id)) {
			id = newItemId(item);
		}
		taken.add(id);
		added.push({ id, item });
		const entry: ItemEntry = { id, ref };
		return JSON.stringify(entry);
	});

	const storage = getResponsesStorage();
	// Items first, so a listed entry always has its item.
	await storage.setMany(
		[...itemEntries].map(([key, value]) => ({ key, value })),
		RESPONSES_TTL_SECONDS,
	);
	const result = await storage.appendToList(
		conversationItemsKey(projectId, conversationId),
		entries,
		{
			guardKey: conversationKey(projectId, conversationId),
			maxLength: CONVERSATION_MAX_ITEMS,
			ttlSeconds: RESPONSES_TTL_SECONDS,
		},
	);
	return { result, items: result === "appended" ? added : [] };
}

/**
 * Remove an item from a conversation. Returns false when the conversation has
 * no such item. The item itself stays in the item store until it expires.
 */
export async function deleteConversationItem(
	projectId: string,
	conversationId: string,
	itemId: string,
): Promise<boolean> {
	const entries = await readEntries(projectId, conversationId);
	const match = entries.find(({ entry }) => entry.id === itemId);
	if (!match) {
		return false;
	}
	return await getResponsesStorage().removeFromList(
		conversationItemsKey(projectId, conversationId),
		match.raw,
	);
}

async function touchConversation(
	projectId: string,
	conversationId: string,
	itemKeys: string[],
): Promise<void> {
	await getResponsesStorage().touch(
		[
			conversationKey(projectId, conversationId),
			conversationItemsKey(projectId, conversationId),
			...new Set(itemKeys),
		],
		RESPONSES_TTL_SECONDS,
	);
}
