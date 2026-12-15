import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

const LIST_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 100;

// `include=x`, repeated or as `include[]=x` (how the OpenAI SDKs send it).
export function includesEncryptedReasoning(c: Context<ServerTypes>): boolean {
	return [
		...(c.req.queries("include") ?? []),
		...(c.req.queries("include[]") ?? []),
	].includes("reasoning.encrypted_content");
}

/**
 * Restate a stored item as an item-list entry: every entry has an id and a
 * type, and message content is a list of content parts.
 */
export function toListItem(
	item: unknown,
	id: string,
	includeEncryptedReasoning: boolean,
): Record<string, unknown> {
	const entry: Record<string, unknown> =
		item && typeof item === "object"
			? { ...(item as Record<string, unknown>) }
			: { role: "user", content: [] };
	if (entry.type === undefined && typeof entry.role === "string") {
		entry.type = "message";
	}
	if (entry.type === "message") {
		if (typeof entry.content === "string") {
			entry.content = [
				{
					type: entry.role === "assistant" ? "output_text" : "input_text",
					text: entry.content,
				},
			];
		}
		entry.status ??= "completed";
	}
	if (entry.type === "reasoning" && !includeEncryptedReasoning) {
		delete entry.encrypted_content;
	}
	return { ...entry, id };
}

/**
 * One page of an item list from the `limit` (1–100, default 20), `order`
 * (default desc) and `after` query parameters. `items` come oldest first, with
 * unique ids. Returns the error message for an invalid query.
 */
export function pageItems(
	c: Context<ServerTypes>,
	items: Record<string, unknown>[],
	unknownAfter: (after: string) => string,
):
	| { error: string }
	| {
			object: "list";
			data: Record<string, unknown>[];
			first_id: string | null;
			last_id: string | null;
			has_more: boolean;
	  } {
	const limitParam = c.req.query("limit");
	const limit =
		limitParam === undefined ? LIST_DEFAULT_LIMIT : Number(limitParam);
	if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) {
		return {
			error: `limit must be an integer between 1 and ${LIST_MAX_LIMIT}`,
		};
	}
	const order = c.req.query("order") ?? "desc";
	if (order !== "asc" && order !== "desc") {
		return { error: "order must be asc or desc" };
	}

	const ordered = order === "desc" ? [...items].reverse() : items;
	let start = 0;
	const after = c.req.query("after");
	if (after !== undefined) {
		const index = ordered.findIndex((item) => item.id === after);
		if (index === -1) {
			return { error: unknownAfter(after) };
		}
		start = index + 1;
	}
	const page = ordered.slice(start, start + limit);

	return {
		object: "list",
		data: page,
		first_id: (page[0]?.id as string | undefined) ?? null,
		last_id: (page.at(-1)?.id as string | undefined) ?? null,
		has_more: start + limit < ordered.length,
	};
}
