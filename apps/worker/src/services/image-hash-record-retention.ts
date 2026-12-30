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

/** Days an image hash record is kept. */
export const IMAGE_HASH_RECORD_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = IMAGE_HASH_RECORD_RETENTION_DAYS * DAY_MS;
const BATCH_SIZE = 5000;
const MAX_BATCHES_PER_RUN = 50;

/**
 * Deletes image hash records older than {@link IMAGE_HASH_RECORD_RETENTION_DAYS}
 * days, whatever `ENABLE_DATA_RETENTION_CLEANUP` says, since the cap is part
 * of the privacy policy. Skips organizations on legal hold. Returns the
 * number of rows deleted.
 */
export async function cleanupExpiredImageHashRecords(
	now = new Date(),
	isStopRequested: () => boolean = () => false,
): Promise<number> {
	const table = tables.imageHashRecord;
	const cutoff = new Date(now.getTime() - RETENTION_MS);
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
						lt(table.createdAt, cutoff),
						excludeLegalHoldOrganizations(
							table.organizationId,
							heldOrganizationIds,
						),
						// Rows stay locked until the delete, so this re-check covers a
						// hold placed after the snapshot.
						organizationNotOnLegalHold(table.organizationId, now),
					),
				)
				.orderBy(table.createdAt)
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
		logger.info("Deleted expired image hash records", {
			deleted,
		});
	}
	return deleted;
}
