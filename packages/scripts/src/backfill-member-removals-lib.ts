import {
	and,
	asc,
	db,
	eq,
	gt,
	inArray,
	isNull,
	MEMBER_REMOVAL_ACTIONS,
	MEMBER_RETURN_ACTIONS,
	ne,
	or,
	saveMemberHistory,
	tables,
} from "@llmgateway/db";
import { getMailboxHashes } from "@llmgateway/shared/email-comparison";

interface AuditedRemoval {
	/** Null when another account has returned with that address since. */
	mailboxHash: string | null;
	source: "team" | "directory";
	removedAt: Date;
}

/** Removals of an organization that nothing in the audit log ended. */
async function openRemovals(organizationId: string) {
	const { auditLog } = tables;
	const entries = await db
		.select({
			action: auditLog.action,
			actorId: auditLog.userId,
			createdAt: auditLog.createdAt,
			metadata: auditLog.metadata,
		})
		.from(auditLog)
		.where(
			and(
				eq(auditLog.organizationId, organizationId),
				inArray(auditLog.action, [
					...MEMBER_REMOVAL_ACTIONS,
					...MEMBER_RETURN_ACTIONS,
				]),
			),
		)
		.orderBy(asc(auditLog.createdAt), asc(auditLog.id));

	const open = new Map<string, AuditedRemoval>();
	for (const { action, actorId, createdAt, metadata } of entries) {
		const userId = metadata?.targetUserId;
		if (!userId) {
			continue;
		}
		const email = metadata?.targetUserEmail;
		const mailboxHash = email ? getMailboxHashes(email)[0] : null;
		open.delete(userId);
		// Members who left by themselves may join again.
		const left = action === "team_member.remove" && userId === actorId;
		if (!left && MEMBER_REMOVAL_ACTIONS.some((removal) => removal === action)) {
			open.set(userId, {
				mailboxHash,
				source: action === "team_member.remove" ? "team" : "directory",
				removedAt: createdAt,
			});
			continue;
		}
		for (const removal of open.values()) {
			if (removal.mailboxHash === mailboxHash) {
				removal.mailboxHash = null;
			}
		}
	}
	return open;
}

async function backfillOrganization(organizationId: string, commit: boolean) {
	const removals = await openRemovals(organizationId);
	if (removals.size === 0) {
		return 0;
	}
	const members = await db
		.select({ id: tables.user.id, email: tables.user.email })
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.user.id, tables.userOrganization.userId))
		.where(eq(tables.userOrganization.organizationId, organizationId));
	const memberMailboxes = members.map(
		({ email }) => getMailboxHashes(email)[0],
	);

	let copied = 0;
	for (const [userId, { mailboxHash, source, removedAt }] of removals) {
		if (members.some((member) => member.id === userId)) {
			continue;
		}
		const user = await db.query.user.findFirst({
			where: { id: { eq: userId } },
			columns: { email: true },
		});
		const mailboxHashes = [
			...(user ? [getMailboxHashes(user.email)[0]] : []),
			...(mailboxHash && !memberMailboxes.includes(mailboxHash)
				? [mailboxHash]
				: []),
		];
		if (mailboxHashes.length === 0) {
			continue;
		}
		if (commit) {
			await saveMemberHistory(db, {
				organizationId,
				userId,
				mailboxHashes,
				source,
				removedAt,
			});
		}
		copied++;
	}
	return copied;
}

/**
 * Copies the removals in the audit log to `organization_member_history`, one
 * organization at a time. Newer rows are kept, so it can run again.
 */
export async function backfillMemberRemovals(options: {
	commit: boolean;
	batchSize?: number;
	onBatch?: (progress: { organizations: number; removals: number }) => void;
}) {
	const { commit, batchSize = 500, onBatch } = options;
	const progress = { organizations: 0, removals: 0 };
	let cursor = "";
	for (;;) {
		const organizations = await db
			.select({ id: tables.organization.id })
			.from(tables.organization)
			.where(
				and(
					gt(tables.organization.id, cursor),
					or(
						isNull(tables.organization.status),
						ne(tables.organization.status, "deleted"),
					),
				),
			)
			.orderBy(asc(tables.organization.id))
			.limit(batchSize);
		if (organizations.length === 0) {
			return progress;
		}
		const affected = await db
			.selectDistinct({ id: tables.auditLog.organizationId })
			.from(tables.auditLog)
			.where(
				and(
					inArray(
						tables.auditLog.organizationId,
						organizations.map(({ id }) => id),
					),
					inArray(tables.auditLog.action, [...MEMBER_REMOVAL_ACTIONS]),
				),
			);
		for (const { id } of affected) {
			progress.removals += await backfillOrganization(id, commit);
		}
		progress.organizations += organizations.length;
		onBatch?.(progress);
		cursor = organizations[organizations.length - 1].id;
	}
}
