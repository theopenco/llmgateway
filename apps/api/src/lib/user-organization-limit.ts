import {
	and,
	countDistinct,
	eq,
	inArray,
	ne,
	sql,
	tables,
} from "@llmgateway/db";

import type { AuditLogMetadata, db } from "@llmgateway/db";

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const DEFAULT_USER_ORGANIZATION_LIMIT = 3;

/**
 * All the refusing organization and its directory are told. The reason would let
 * anyone who sends an invite learn how many organizations a person belongs to.
 */
export const CANNOT_BE_ADDED_MESSAGE =
	"This person can't be added right now. Ask them to contact support.";

/** The same in the audit log. Stored like this: customers read and export it. */
export const CANNOT_BE_ADDED_REASON = "cannot_be_added";

/** Audit log metadata for our admin area, which does see the reason. */
export function adminAuditMetadata(
	metadata: AuditLogMetadata | null,
): AuditLogMetadata | null {
	return metadata?.reason === CANNOT_BE_ADDED_REASON
		? { ...metadata, reason: "organization_limit" }
		: metadata;
}

export class UserOrganizationLimitError extends Error {
	public constructor(
		public readonly userId: string,
		public readonly limit: number,
		public readonly organizationCount: number,
	) {
		super("The user has reached their organization limit");
		this.name = "UserOrganizationLimitError";
	}
}

/** `user.organizationLimit` (set by admins) takes precedence over the default. */
export function resolveUserOrganizationLimit(
	organizationLimit: number | null | undefined,
): number {
	return organizationLimit ?? DEFAULT_USER_ORGANIZATION_LIMIT;
}

/**
 * Organizations counted toward each user's limit, in any role. DevPass and Chat
 * organizations are created automatically and have no other members, so they do
 * not count. Neither does a blocked or disabled one (status `deleted`); one
 * suspended for a review (`inactive`) does. Restoring one checks no limit: its
 * members keep their membership, over the limit if need be.
 */
export async function countUserOrganizations(
	client: Pick<DbTransaction, "select">,
	userIds: string[],
	excludeOrganizationId?: string,
): Promise<Map<string, number>> {
	if (userIds.length === 0) {
		return new Map();
	}
	const rows = await client
		.select({
			userId: tables.userOrganization.userId,
			// Not rows: a membership can be stored twice (no unique constraint).
			count: countDistinct(tables.userOrganization.organizationId),
		})
		.from(tables.userOrganization)
		.innerJoin(
			tables.organization,
			eq(tables.userOrganization.organizationId, tables.organization.id),
		)
		.where(
			and(
				inArray(tables.userOrganization.userId, userIds),
				eq(tables.organization.kind, "default"),
				// Nullable column: a plain <> would skip rows without a status.
				sql`${tables.organization.status} IS DISTINCT FROM 'deleted'`,
				excludeOrganizationId
					? ne(tables.organization.id, excludeOrganizationId)
					: undefined,
			),
		)
		.groupBy(tables.userOrganization.userId);
	return new Map(rows.map((row) => [row.userId, row.count]));
}

/** Serializes everything that adds an organization membership for one user. */
export async function lockUserOrganizations(
	tx: Pick<DbTransaction, "execute">,
	userId: string,
): Promise<void> {
	await tx.execute(
		sql`SELECT pg_advisory_xact_lock(hashtext(${`user-organizations:${userId}`}))`,
	);
}

/**
 * Throws when the user cannot take one more membership. Holds a per-user lock
 * until commit, so insert the membership in the same transaction. Existing
 * memberships over the limit are kept.
 */
export async function assertUserOrganizationCapacity(
	tx: DbTransaction,
	userId: string,
	joiningOrganizationId?: string,
): Promise<void> {
	await lockUserOrganizations(tx, userId);
	const user = await tx.query.user.findFirst({
		where: { id: { eq: userId } },
		columns: { organizationLimit: true },
	});
	const limit = resolveUserOrganizationLimit(user?.organizationLimit);
	const counts = await countUserOrganizations(
		tx,
		[userId],
		joiningOrganizationId,
	);
	const organizationCount = counts.get(userId) ?? 0;
	if (organizationCount >= limit) {
		throw new UserOrganizationLimitError(userId, limit, organizationCount);
	}
}
