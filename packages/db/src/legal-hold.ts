import { and, eq, gt, notExists, sql } from "drizzle-orm";

import { db } from "./db.js";
import { organization } from "./schema.js";

import type { AnyColumn, SQL } from "drizzle-orm";

/**
 * Statement-level guard for destructive writes: true unless the row's
 * organization is on legal hold at `now`. Re-checks the hold inside the
 * statement, so a hold committed after a snapshot of held organizations still
 * protects the row.
 */
export function organizationNotOnLegalHold(
	organizationId: AnyColumn,
	now = new Date(),
): SQL {
	return notExists(
		db
			.select({ one: sql`1` })
			.from(organization)
			.where(
				and(
					eq(organization.id, organizationId),
					gt(organization.legalHoldUntil, now),
				),
			),
	);
}
