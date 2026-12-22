import {
	and,
	db,
	eq,
	gt,
	gte,
	inArray,
	lt,
	SIGN_IN_RECORD_RETENTION_MONTHS,
	tables,
	upsertSignInRecords,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/**
 * Marks the copy of pre-existing sessions as done; `value` is when the last
 * copy began.
 */
export const SIGN_IN_RECORD_BACKFILL_SETTING_ID =
	"sign_in_record_session_backfill";
const BACKFILL_BATCH_SIZE = 1000;
// Each pass re-reads this much before the previous one began.
const CATCH_UP_OVERLAP_MS = 10 * 60 * 1000;
const PURGE_BATCH_SIZE = 5000;
const MAX_BATCHES_PER_RUN = 50;

/**
 * Copies every existing session into the retained sign-in records once, in
 * batches, then on every pass the sessions updated since the previous one.
 * Sign-ins write their record from the API; this covers those an API process
 * did not write (from before the rollout, queue full, or the process died
 * with the record still queued), as long as the session row still exists.
 * Returns the number of sessions read.
 */
export async function backfillSignInRecordsFromSessions(
	isStopRequested: () => boolean = () => false,
	now = new Date(),
): Promise<number> {
	const done = await db.query.systemSetting.findFirst({
		where: { id: { eq: SIGN_IN_RECORD_BACKFILL_SETTING_ID } },
		columns: { enabled: true, value: true },
	});
	const startedAt = done?.enabled && done.value ? new Date(done.value) : null;
	if (done?.enabled && !startedAt) {
		return 0;
	}
	const since = startedAt
		? new Date(startedAt.getTime() - CATCH_UP_OVERLAP_MS)
		: null;
	const s = tables.session;
	let cursor = "";
	let read = 0;
	while (!isStopRequested()) {
		const sessions = await db
			.select({
				id: s.id,
				userId: s.userId,
				ipAddress: s.ipAddress,
				userAgent: s.userAgent,
				createdAt: s.createdAt,
				updatedAt: s.updatedAt,
			})
			.from(s)
			.where(and(gt(s.id, cursor), since ? gte(s.updatedAt, since) : undefined))
			.orderBy(s.id)
			.limit(BACKFILL_BATCH_SIZE);
		if (sessions.length === 0) {
			await db
				.insert(tables.systemSetting)
				.values({
					id: SIGN_IN_RECORD_BACKFILL_SETTING_ID,
					enabled: true,
					value: now.toISOString(),
				})
				.onConflictDoUpdate({
					target: tables.systemSetting.id,
					set: { value: now.toISOString(), updatedAt: now },
				});
			if (!startedAt) {
				logger.info("Backfilled sign-in records from sessions", { read });
			}
			break;
		}
		await upsertSignInRecords(
			db,
			sessions.map((row) => ({
				userId: row.userId,
				ipAddress: row.ipAddress,
				userAgent: row.userAgent,
				firstSeenAt: row.createdAt,
				lastSeenAt: row.updatedAt,
			})),
		);
		read += sessions.length;
		cursor = sessions.at(-1)?.id ?? cursor;
	}
	return read;
}

/**
 * Deletes sign-in records last seen more than
 * {@link SIGN_IN_RECORD_RETENTION_MONTHS} months ago, except those of a
 * deactivated (blocked) account. Returns the number of rows deleted.
 */
export async function cleanupExpiredSignInRecords(
	now = new Date(),
	isStopRequested: () => boolean = () => false,
): Promise<number> {
	const r = tables.signInRecord;
	const cutoff = new Date(now);
	cutoff.setUTCMonth(cutoff.getUTCMonth() - SIGN_IN_RECORD_RETENTION_MONTHS);
	let deleted = 0;
	for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
		if (isStopRequested()) {
			break;
		}
		const expired = await db
			.select({ id: r.id })
			.from(r)
			.innerJoin(tables.user, eq(tables.user.id, r.userId))
			.where(and(lt(r.lastSeenAt, cutoff), eq(tables.user.status, "active")))
			.limit(PURGE_BATCH_SIZE);
		if (expired.length === 0) {
			break;
		}
		// Re-checked on delete: a sign-in or a block in between keeps the row.
		await db.delete(r).where(
			and(
				inArray(
					r.id,
					expired.map((row) => row.id),
				),
				lt(r.lastSeenAt, cutoff),
				inArray(
					r.userId,
					db
						.select({ id: tables.user.id })
						.from(tables.user)
						.where(eq(tables.user.status, "active")),
				),
			),
		);
		deleted += expired.length;
		if (expired.length < PURGE_BATCH_SIZE) {
			break;
		}
	}
	if (deleted > 0) {
		logger.info("Deleted expired sign-in records", { deleted });
	}
	return deleted;
}
