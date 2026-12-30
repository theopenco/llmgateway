import {
	and,
	caseHoldsSuspension,
	db,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	lt,
	notExists,
	or,
	SIGN_IN_RECORD_RETENTION_MONTHS,
	signInRecordsEnabledSince,
	sql,
	tables,
	upsertSignInRecords,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

/** `value` is when the last completed copy of new sessions began. */
export const SIGN_IN_RECORD_COPY_CURSOR_ID = "sign_in_record_copy_cursor";
const COPY_BATCH_SIZE = 1000;
// Each pass scans the session table, so one an hour across all replicas.
const COPY_INTERVAL_MS = 60 * 60 * 1000;
// Each pass re-reads this much before the previous one began.
const COPY_OVERLAP_MS = 10 * 60 * 1000;
const PURGE_BATCH_SIZE = 5000;
const MAX_BATCHES_PER_RUN = 50;

/**
 * While sign-in records are switched on, copies the sessions created since the
 * previous pass. The API writes a record at sign-in; this covers one it could
 * not write (queue full, or the process died). Never copies a session from
 * before the switch was turned on. Returns the number of sessions read.
 */
export async function copyNewSessionsToSignInRecords(
	isStopRequested: () => boolean = () => false,
	now = new Date(),
): Promise<number> {
	const enabledSince = await signInRecordsEnabledSince(db);
	if (!enabledSince) {
		return 0;
	}
	const cursorRow = await db.query.systemSetting.findFirst({
		where: { id: { eq: SIGN_IN_RECORD_COPY_CURSOR_ID } },
		columns: { value: true },
	});
	const lastCopyAt = cursorRow?.value ? new Date(cursorRow.value) : null;
	if (
		lastCopyAt &&
		lastCopyAt > enabledSince &&
		now.getTime() - lastCopyAt.getTime() < COPY_INTERVAL_MS
	) {
		return 0;
	}
	const previous = lastCopyAt
		? new Date(lastCopyAt.getTime() - COPY_OVERLAP_MS)
		: enabledSince;
	const since = previous > enabledSince ? previous : enabledSince;
	const s = tables.session;
	let lastId = "";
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
			.where(and(gt(s.id, lastId), gte(s.createdAt, since)))
			.orderBy(s.id)
			.limit(COPY_BATCH_SIZE);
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
		if (sessions.length < COPY_BATCH_SIZE) {
			const value = now.toISOString();
			await db
				.insert(tables.systemSetting)
				.values({ id: SIGN_IN_RECORD_COPY_CURSOR_ID, enabled: true, value })
				.onConflictDoUpdate({
					target: tables.systemSetting.id,
					set: { value, updatedAt: now },
				});
			break;
		}
		lastId = sessions.at(-1)?.id ?? lastId;
	}
	return read;
}

/**
 * Deletes sign-in records last seen more than
 * {@link SIGN_IN_RECORD_RETENTION_MONTHS} months ago. Those of a deactivated
 * account stay until its deactivation is that long ago too. The block that
 * deactivated it holds the date; without one only the last use counts. Skips
 * every member of an organization on legal hold or held suspended by a
 * child-safety review case. Returns the number of rows deleted.
 */
export async function cleanupExpiredSignInRecords(
	now = new Date(),
	isStopRequested: () => boolean = () => false,
): Promise<number> {
	const r = tables.signInRecord;
	const u = tables.user;
	const b = tables.organizationBlock;
	const o = tables.organization;
	const uo = tables.userOrganization;
	const c = tables.childSafetyReviewCase;
	const cutoff = new Date(now);
	cutoff.setUTCMonth(cutoff.getUTCMonth() - SIGN_IN_RECORD_RETENTION_MONTHS);
	const activeOrDeactivatedBeforeCutoff = or(
		eq(u.status, "active"),
		notExists(
			db
				.select({ id: b.id })
				.from(b)
				.where(
					and(
						gte(b.createdAt, cutoff),
						sql`${u.id} = any(${b.deactivatedUserIds})`,
						// Not a block the member was only passed to, by an unblock of the
						// earlier one that still held them when it was made.
						sql`not exists (
							select 1 from ${b} as earlier
							where ${u.id} = any(earlier.deactivated_user_ids)
								and earlier.created_at < ${b.createdAt}
								and coalesce(earlier.unblocked_at, 'infinity') > ${b.createdAt}
						)`,
					),
				),
		),
	);
	const notOnHold = notExists(
		db
			.select({ id: uo.id })
			.from(uo)
			.innerJoin(o, eq(o.id, uo.organizationId))
			.leftJoin(c, and(eq(c.organizationId, o.id), caseHoldsSuspension))
			.where(
				and(
					eq(uo.userId, u.id),
					or(gt(o.legalHoldUntil, now), isNotNull(c.id)),
				),
			),
	);
	const expired = and(
		lt(r.lastSeenAt, cutoff),
		inArray(
			r.userId,
			db
				.select({ id: u.id })
				.from(u)
				.where(and(activeOrDeactivatedBeforeCutoff, notOnHold)),
		),
	);
	let deleted = 0;
	for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
		if (isStopRequested()) {
			break;
		}
		const result = await db.transaction(async (tx) => {
			const rows = await tx
				.select({ id: r.id, userId: r.userId })
				.from(r)
				.where(expired)
				.limit(PURGE_BATCH_SIZE);
			if (rows.length === 0) {
				return { found: 0, deleted: 0 };
			}
			// Both holds are written under the organization's row lock, so one in
			// flight commits before the check below or waits for this delete.
			await tx
				.select({ id: o.id })
				.from(o)
				.where(
					inArray(
						o.id,
						tx
							.select({ id: uo.organizationId })
							.from(uo)
							.where(
								inArray(uo.userId, [...new Set(rows.map((row) => row.userId))]),
							),
					),
				)
				.orderBy(o.id)
				.for("share");
			// Checked again: a hold, a sign-in or a block in between keeps the row.
			const gone = await tx
				.delete(r)
				.where(
					and(
						inArray(
							r.id,
							rows.map((row) => row.id),
						),
						expired,
					),
				)
				.returning({ id: r.id });
			return { found: rows.length, deleted: gone.length };
		});
		deleted += result.deleted;
		if (result.found < PURGE_BATCH_SIZE) {
			break;
		}
	}
	if (deleted > 0) {
		logger.info("Deleted expired sign-in records", { deleted });
	}
	return deleted;
}
