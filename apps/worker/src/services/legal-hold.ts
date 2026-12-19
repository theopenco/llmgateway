import { db, gt, sql, tables } from "@llmgateway/db";

import type { AnyColumn, SQL } from "@llmgateway/db";

/**
 * Organizations whose legal hold is in effect. Retention cleanup skips their
 * logs, flagged payloads and batch files until the hold lapses.
 */
export async function getLegalHoldOrganizationIds(
	now = new Date(),
): Promise<string[]> {
	const rows = await db
		.select({ id: tables.organization.id })
		.from(tables.organization)
		.where(gt(tables.organization.legalHoldUntil, now));
	return rows.map((row) => row.id);
}

/**
 * Filter excluding the held organizations, or undefined when none are held.
 * One array bind keeps the statement text constant.
 */
export function excludeLegalHoldOrganizations(
	column: AnyColumn,
	organizationIds: string[],
): SQL | undefined {
	if (organizationIds.length === 0) {
		return undefined;
	}
	return sql`NOT (${column} = ANY(${sql.param(organizationIds)}::text[]))`;
}
