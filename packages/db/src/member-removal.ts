import { sql, type SQL } from "drizzle-orm";

import { organizationMemberRemoval } from "./schema.js";

import type { db } from "./db.js";

type Removal = typeof organizationMemberRemoval.$inferInsert;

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
 * Stores a removal for each of a person's mailboxes, unless that mailbox
 * already has a newer removal or return. Returns the number of stored rows.
 */
export async function saveMemberRemoval(
	database: Pick<typeof db, "insert">,
	mailboxHashes: readonly string[],
	removal: Pick<
		Removal,
		"organizationId" | "userId" | "source" | "externalIdHash" | "reportedAt"
	> & { removedAt: Date | SQL },
): Promise<number> {
	if (mailboxHashes.length === 0) {
		return 0;
	}
	const stored = await database
		.insert(organizationMemberRemoval)
		.values(
			[...new Set(mailboxHashes)]
				.sort()
				.map((mailboxHash) => ({ ...removal, mailboxHash })),
		)
		.onConflictDoUpdate({
			target: [
				organizationMemberRemoval.organizationId,
				organizationMemberRemoval.mailboxHash,
			],
			set: {
				userId: sql`excluded.user_id`,
				source: sql`excluded.source`,
				// Kept when this removal of the same account does not know it.
				externalIdHash: sql`coalesce(excluded.external_id_hash, CASE WHEN ${organizationMemberRemoval.userId} = excluded.user_id THEN ${organizationMemberRemoval.externalIdHash} END)`,
				removedAt: sql`excluded.removed_at`,
				endedAt: null,
				reportedAt: null,
				updatedAt: new Date(),
			},
			setWhere: sql`coalesce(${organizationMemberRemoval.endedAt}, ${organizationMemberRemoval.removedAt}) < excluded.removed_at`,
		})
		.returning({ id: organizationMemberRemoval.id });
	return stored.length;
}
