import { shortid } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	itemStorageKey,
	ownItemId,
	RESPONSES_STORAGE_KEY_PREFIX,
	RESPONSES_TTL_SECONDS,
	storeItems,
	type ItemToStore,
} from "./response-state.js";
import {
	getResponsesStorage,
	type ListAppendResult,
	type ListEntry,
	type ListGuard,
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

function conversationReservationsKey(
	projectId: string,
	conversationId: string,
): string {
	return `${RESPONSES_STORAGE_KEY_PREFIX}conv-reserved:${projectId}:${conversationId}`;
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
	const appended = await appendConversationItems(
		projectId,
		id,
		items.map((item) => ({ item, generated: false })),
	);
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
	await storage.delete([
		key,
		conversationItemsKey(projectId, conversationId),
		conversationReservationsKey(projectId, conversationId),
	]);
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

function listGuard(projectId: string, conversationId: string): ListGuard {
	return {
		guardKey: conversationKey(projectId, conversationId),
		reservationsKey: conversationReservationsKey(projectId, conversationId),
		maxLength: CONVERSATION_MAX_ITEMS,
		ttlSeconds: RESPONSES_TTL_SECONDS,
		nowMs: Date.now(),
	};
}

/**
 * Append items to a conversation in one atomic step. Each item is stored by
 * content hash, or by id if the gateway generated it (see `storeItems`), so
 * an id the caller chose never decides where its content is stored. An item
 * keeps its own id in the conversation unless the conversation already has
 * it (checked atomically, so concurrent appends never duplicate an id);
 * id-less items get a new one.
 *
 * A turn appended with the `reservation` it took before running is not
 * refused for size while that reservation is live; any other append must fit
 * beside the live reservations. An accepted append renews the TTL of every
 * item in the conversation; a refused one renews nothing.
 */
export async function appendConversationItems(
	projectId: string,
	conversationId: string,
	items: ItemToStore[],
	options: { reservation?: string } = {},
): Promise<{ result: ListAppendResult; items: ConversationItem[] }> {
	// Items first, so a listed entry always has its item.
	const refs = await storeItems(projectId, items);
	const entries = items.map(({ item }, index): ListEntry => {
		const ref = refs[index]!;
		const id = ownItemId(item) ?? newItemId(item);
		const fallbackId = newItemId(item);
		const entry: ItemEntry = { id, ref };
		const fallback: ItemEntry = { id: fallbackId, ref };
		return {
			id,
			value: JSON.stringify(entry),
			fallbackId,
			fallbackValue: JSON.stringify(fallback),
		};
	});

	const { result, ids } = await getResponsesStorage().appendToList(
		conversationItemsKey(projectId, conversationId),
		entries,
		{ ...listGuard(projectId, conversationId), ...options },
	);
	if (result === "appended") {
		// The append renewed the conversation and its list; renew the items it
		// already held too, so none expires before the conversation does.
		try {
			const listed = await readEntries(projectId, conversationId);
			await touchConversation(
				projectId,
				conversationId,
				listed.map(({ entry }) => itemStorageKey(projectId, entry.ref)),
			);
		} catch (error) {
			logger.warn("Failed to refresh conversation items", {
				conversationId,
				projectId,
				error,
			});
		}
	}
	return {
		result,
		items:
			result === "appended"
				? items.map(({ item }, index) => ({ id: ids[index]!, item }))
				: [],
	};
}

export type ConversationTurnReservation =
	{ result: "reserved"; reservation: string } | { result: "missing" | "full" };

/**
 * Reserve room for a turn of `itemCount` items before it runs, so a turn that
 * is billed is never refused for size when it is appended. The reservation
 * lapses after `ttlMs` if it is neither consumed by the append nor released.
 */
export async function reserveConversationTurn(
	projectId: string,
	conversationId: string,
	itemCount: number,
	ttlMs: number,
): Promise<ConversationTurnReservation> {
	const guard = listGuard(projectId, conversationId);
	const reservation = `${shortid(24)}:${itemCount}`;
	const result = await getResponsesStorage().reserveListSpace(
		conversationItemsKey(projectId, conversationId),
		{
			member: reservation,
			count: itemCount,
			expiresAtMs: guard.nowMs + ttlMs,
		},
		guard,
	);
	return result === "reserved" ? { result, reservation } : { result };
}

/** Release a turn's reservation that will not be appended. */
export async function releaseConversationTurn(
	projectId: string,
	conversationId: string,
	reservation: string,
): Promise<void> {
	await getResponsesStorage().releaseListReservation(
		conversationReservationsKey(projectId, conversationId),
		reservation,
	);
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
