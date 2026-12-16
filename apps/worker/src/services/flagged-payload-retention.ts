import {
	and,
	db,
	lt,
	organizationNotOnLegalHold,
	sql,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

import {
	excludeLegalHoldOrganizations,
	getLegalHoldOrganizationIds,
} from "./legal-hold.js";

const BATCH_SIZE = 1000;
const MAX_BATCHES_PER_RUN = 50;

/**
 * Deletes preserved content filter payloads past `expires_at`: 90 days after
 * they were flagged, or one year after an NCMEC report. Runs whatever
 * `ENABLE_DATA_RETENTION_CLEANUP` says, since the cap is part of the privacy
 * policy. Skips organizations on legal hold. Returns the number of rows
 * deleted.
 */
export async function cleanupExpiredFlaggedPayloads(
	now = new Date(),
	isStopRequested: () => boolean = () => false,
): Promise<number> {
	const table = tables.contentFilterFlaggedPayload;
	const heldOrganizationIds = await getLegalHoldOrganizationIds(now);
	let deleted = 0;
	for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
		if (isStopRequested()) {
			break;
		}
		const count = await db.transaction(async (tx) => {
			const expired = await tx
				.select({ id: table.id })
				.from(table)
				.where(
					and(
						lt(table.expiresAt, now),
						excludeLegalHoldOrganizations(
							table.organizationId,
							heldOrganizationIds,
						),
						// Rows stay locked until the delete, so this re-check covers a
						// hold placed after the snapshot.
						organizationNotOnLegalHold(table.organizationId, now),
					),
				)
				.orderBy(table.expiresAt)
				.limit(BATCH_SIZE)
				.for("update", { skipLocked: true });
			if (expired.length === 0) {
				return 0;
			}
			// One array bind keeps the statement text constant across batch sizes.
			await tx
				.delete(table)
				.where(
					sql`${table.id} = ANY(${sql.param(expired.map((row) => row.id))}::text[])`,
				);
			return expired.length;
		});
		deleted += count;
		if (count < BATCH_SIZE) {
			break;
		}
	}
	if (deleted > 0) {
		logger.info("Deleted expired flagged content filter payloads", {
			deleted,
		});
	}
	return deleted;
}
