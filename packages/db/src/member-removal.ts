import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { organizationMemberHistory as row } from "./schema.js";

import type { db } from "./db.js";

/**
 * The database's time, like the defaults of the invitations and audit entries
 * that removals are compared with. It is later than any lock taken before.
 */
export const databaseNow = sql`statement_timestamp()`;

/** Audit actions that say that a person was removed from an organization. */
export const MEMBER_REMOVAL_ACTIONS = [
	"team_member.remove",
	"scim.user.deactivate",
	"scim.user.deprovision",
] as const;

/** Audit actions that say that an administrator's decision added a person. */
export const MEMBER_RETURN_ACTIONS = [
	"team_member.invite_accept",
	"scim.user.provision",
	"scim.user.activate",
] as const;

/**
 * Adds to what an organization knows about an account: hashes of its addresses
 * and, with `removedAt`, a removal. A stored removal or return that is newer
 * stays. Returns all hashes, and those of what the directory sent last.
 */
export async function saveMemberHistory(
	database: Pick<typeof db, "insert">,
	entry: Omit<
		typeof row.$inferInsert,
		"id" | "createdAt" | "updatedAt" | "endedAt" | "removedAt"
	> & { removedAt?: Date | SQL },
): Promise<
	Pick<typeof row.$inferSelect, "mailboxHashes" | "pushedMailboxHashes">
> {
	const ifNewer = (next: SQL, stored: SQLWrapper) =>
		sql`CASE WHEN excluded.removed_at > coalesce(${row.endedAt}, ${row.removedAt}, '-infinity') THEN ${next} ELSE ${stored} END`;
	const [saved] = await database
		.insert(row)
		.values(entry)
		.onConflictDoUpdate({
			target: [row.organizationId, row.userId],
			set: {
				mailboxHashes: sql`ARRAY(SELECT DISTINCT unnest(${row.mailboxHashes} || excluded.mailbox_hashes))`,
				pushedMailboxHashes: sql`coalesce(excluded.pushed_mailbox_hashes, ${row.pushedMailboxHashes})`,
				externalIdHash: sql`coalesce(excluded.external_id_hash, ${row.externalIdHash})`,
				source: ifNewer(sql`excluded.source`, row.source),
				removedAt: ifNewer(sql`excluded.removed_at`, row.removedAt),
				endedAt: ifNewer(sql`null`, row.endedAt),
				reportedAt: ifNewer(sql`excluded.reported_at`, row.reportedAt),
				updatedAt: new Date(),
			},
		})
		.returning({
			mailboxHashes: row.mailboxHashes,
			pushedMailboxHashes: row.pushedMailboxHashes,
		});
	return saved;
}
