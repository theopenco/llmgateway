import { eq, inArray, sql } from "drizzle-orm";

import { session, signInRecord, systemSetting } from "./schema.js";

import type { db } from "./db.js";

type Executor = Pick<typeof db, "insert" | "select">;

/**
 * Admin switch, off by default: keep a record of sign-in addresses. `value` is
 * when it was last turned on. A sign-in from before then is recorded only when
 * a block is about to delete its session (retainSessionAddresses).
 */
export const SIGN_IN_RECORDS_SETTING_ID = "sign_in_records";

/** When the switch was turned on, or null while it is off. */
export async function signInRecordsEnabledSince(
	executor: Pick<typeof db, "select">,
): Promise<Date | null> {
	const [setting] = await executor
		.select({ enabled: systemSetting.enabled, value: systemSetting.value })
		.from(systemSetting)
		.where(eq(systemSetting.id, SIGN_IN_RECORDS_SETTING_ID))
		.limit(1);
	return setting?.enabled && setting.value ? new Date(setting.value) : null;
}

/** Longer user agents are cut so the unique index stays within limits. */
export const SIGN_IN_RECORD_USER_AGENT_MAX_LENGTH = 512;

/**
 * Months a sign-in record is kept after it was last seen or, for a deactivated
 * (blocked) account, after the deactivation, whichever is later.
 */
export const SIGN_IN_RECORD_RETENTION_MONTHS = 24;

export interface SignInRecordInput {
	userId: string;
	ipAddress: string | null | undefined;
	userAgent: string | null | undefined;
	firstSeenAt?: Date;
	lastSeenAt?: Date;
}

/**
 * Upserts sign-in records: one row per user, address and user agent, keeping
 * the earliest first-seen and latest last-seen. Rows without an address are
 * skipped. Returns the ids of the written rows.
 */
export async function upsertSignInRecords(
	executor: Executor,
	inputs: SignInRecordInput[],
): Promise<{ id: string; userId: string; ipAddress: string }[]> {
	const now = new Date();
	const rows = new Map<
		string,
		{
			userId: string;
			ipAddress: string;
			userAgent: string;
			firstSeenAt: Date;
			lastSeenAt: Date;
		}
	>();
	for (const input of inputs) {
		const ipAddress = input.ipAddress?.trim();
		if (!ipAddress) {
			continue;
		}
		const userAgent = (input.userAgent ?? "").slice(
			0,
			SIGN_IN_RECORD_USER_AGENT_MAX_LENGTH,
		);
		const firstSeenAt = input.firstSeenAt ?? now;
		const lastSeenAt = input.lastSeenAt ?? now;
		// One statement cannot touch a conflicting row twice; merge duplicates.
		const key = JSON.stringify([input.userId, ipAddress, userAgent]);
		const existing = rows.get(key);
		rows.set(key, {
			userId: input.userId,
			ipAddress,
			userAgent,
			firstSeenAt:
				existing && existing.firstSeenAt < firstSeenAt
					? existing.firstSeenAt
					: firstSeenAt,
			lastSeenAt:
				existing && existing.lastSeenAt > lastSeenAt
					? existing.lastSeenAt
					: lastSeenAt,
		});
	}
	if (rows.size === 0) {
		return [];
	}
	return await executor
		.insert(signInRecord)
		// One order for every writer, so concurrent upserts cannot deadlock.
		.values(
			[...rows.entries()]
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([, row]) => row),
		)
		.onConflictDoUpdate({
			target: [
				signInRecord.userId,
				signInRecord.ipAddress,
				signInRecord.userAgent,
			],
			set: {
				firstSeenAt: sql`least(${signInRecord.firstSeenAt}, excluded.first_seen_at)`,
				lastSeenAt: sql`greatest(${signInRecord.lastSeenAt}, excluded.last_seen_at)`,
			},
		})
		.returning({
			id: signInRecord.id,
			userId: signInRecord.userId,
			ipAddress: signInRecord.ipAddress,
		});
}

/**
 * Copies the users' current sessions into their sign-in records before a block
 * deletes them. Does nothing while the switch is off.
 */
export async function retainSessionAddresses(
	executor: Executor,
	userIds: string[],
): Promise<void> {
	if (userIds.length === 0 || !(await signInRecordsEnabledSince(executor))) {
		return;
	}
	const sessions = await executor
		.select({
			userId: session.userId,
			ipAddress: session.ipAddress,
			userAgent: session.userAgent,
			createdAt: session.createdAt,
			updatedAt: session.updatedAt,
		})
		.from(session)
		.where(inArray(session.userId, userIds));
	await upsertSignInRecords(
		executor,
		sessions.map((row) => ({
			userId: row.userId,
			ipAddress: row.ipAddress,
			userAgent: row.userAgent,
			firstSeenAt: row.createdAt,
			lastSeenAt: row.updatedAt,
		})),
	);
}
