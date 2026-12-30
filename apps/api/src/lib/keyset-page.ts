import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { and, db, desc, sql } from "@llmgateway/db";

import type { AnyColumn, SQL } from "@llmgateway/db";

export interface KeysetRow {
	id: string;
	/** The sort timestamp as Postgres text: a JS date would drop microseconds. */
	at: string;
}

const cursorSchema = z.tuple([
	z.string().regex(/^[1-9]\d{3}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/),
	z.string().regex(/^[\w-]{1,100}$/),
]);

function isRealTime(at: string): boolean {
	const date = new Date(`${at.replace(" ", "T")}Z`);
	return (
		!Number.isNaN(date.getTime()) &&
		date.toISOString().slice(0, 10) === at.slice(0, 10)
	);
}

export function encodeCursor({ at, id }: KeysetRow): string {
	return Buffer.from(JSON.stringify([at, id])).toString("base64url");
}

export function decodeCursor(cursor: string): KeysetRow {
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
	} catch (error) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
	}
	const parsed = cursorSchema.safeParse(value);
	if (!parsed.success || !isRealTime(parsed.data[0])) {
		throw new HTTPException(400, { message: "Invalid cursor." });
	}
	return { at: parsed.data[0], id: parsed.data[1] };
}

type Table = Parameters<
	ReturnType<typeof db.select<Record<string, SQL<string>>>>["from"]
>[0];

/** Ids after `cursor`, newest first, at most `limit`. */
export async function keysetRows(
	table: Table,
	{ id, at }: { id: AnyColumn; at: AnyColumn | SQL },
	{
		where,
		cursor,
		limit,
	}: { where: SQL | undefined; cursor: KeysetRow | null; limit: number },
): Promise<KeysetRow[]> {
	return await db
		.select({ id: sql<string>`${id}`, at: sql<string>`${at}::text` })
		.from(table)
		.where(
			and(
				where,
				cursor
					? sql`(${at}, ${id} COLLATE "C") < (${cursor.at}::timestamp, ${cursor.id} COLLATE "C")`
					: undefined,
			),
		)
		.orderBy(desc(at), sql`${id} COLLATE "C" DESC`)
		.limit(limit);
}

/** Cuts rows read with one spare into a page. */
export function toPage<T extends KeysetRow>(rows: T[], limit: number) {
	const page = rows.slice(0, limit);
	const hasMore = rows.length > limit;
	return {
		rows: page,
		pagination: {
			nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
			hasMore,
			limit,
		},
	};
}

/** Puts `items` in the order of `rows`. */
export function inPageOrder<T extends { id: string }>(
	rows: KeysetRow[],
	items: T[],
): T[] {
	const byId = new Map(items.map((item) => [item.id, item]));
	return rows.flatMap((row) => byId.get(row.id) ?? []);
}
