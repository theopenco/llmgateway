import { lockOrganizationMembership } from "@/lib/enterprise-seats.js";

import {
	and,
	db,
	eq,
	inArray,
	isNull,
	lt,
	MEMBER_REMOVAL_ACTIONS,
	MEMBER_RETURN_ACTIONS,
	or,
	saveMemberRemoval,
	tables,
} from "@llmgateway/db";
import {
	getMailboxHashes,
	normalizeEmailForComparison,
} from "@llmgateway/shared/email-comparison";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Database = typeof db | Transaction;
type RemovalSource =
	(typeof tables.organizationMemberRemoval.$inferSelect)["source"];

interface Person {
	/** Unknown for someone who has no account yet. */
	id?: string;
	email: string;
}

interface MemberRemoval {
	source: RemovalSource;
	removedAt: Date;
}

/** The person was removed while they were being added. */
export class MemberRemovedError extends Error {
	constructor(readonly organizationId: string) {
		super("The person was removed from the organization");
		this.name = "MemberRemovedError";
	}
}

const REPORT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

async function getFormerMailboxes(
	database: Database,
	userId: string | undefined,
): Promise<string[]> {
	if (!userId) {
		return [];
	}
	const rows = await database.query.userFormerMailbox.findMany({
		where: { userId: { eq: userId } },
		columns: { mailboxHash: true },
	});
	return rows.map((row) => row.mailboxHash);
}

/** The person's rows, by account or by any known mailbox. */
function removalRowsOf(
	organizationId: string | null,
	person: Person,
	mailboxHashes: string[],
) {
	const { organizationMemberRemoval: removal } = tables;
	return and(
		organizationId ? eq(removal.organizationId, organizationId) : undefined,
		or(
			inArray(removal.mailboxHash, mailboxHashes),
			person.id ? eq(removal.userId, person.id) : undefined,
		),
	);
}

/**
 * Records that a person was removed and revokes their pending invitations. Call
 * in the transaction that deletes the membership, before the delete.
 */
export async function recordMemberRemoval(
	tx: Transaction,
	organizationId: string,
	userId: string,
	source: RemovalSource,
): Promise<void> {
	// Joins hold the same lock, so none runs between their check and the insert.
	await lockOrganizationMembership(tx, organizationId);
	// Locked, so that an address change is either seen here or sees this removal.
	const [user] = await tx
		.select({ email: tables.user.email })
		.from(tables.user)
		.where(eq(tables.user.id, userId))
		.for("share");
	if (!user) {
		return;
	}
	const former = await getFormerMailboxes(tx, userId);
	await saveMemberRemoval(tx, [getMailboxHashes(user.email)[0], ...former], {
		organizationId,
		userId,
		source,
		removedAt: new Date(),
	});

	const mailboxes = new Set([...getMailboxHashes(user.email), ...former]);
	const invites = await tx.query.organizationInvite.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { eq: "pending" },
		},
		columns: { id: true, email: true },
	});
	const own = invites.filter((invite) =>
		getMailboxHashes(invite.email).some((hash) => mailboxes.has(hash)),
	);
	if (own.length > 0) {
		await tx
			.update(tables.organizationInvite)
			.set({ status: "revoked" })
			.where(
				inArray(
					tables.organizationInvite.id,
					own.map((invite) => invite.id),
				),
			);
	}
}

/** The person's last removal, or null when they never were or it has ended. */
export async function getMemberRemoval(
	organizationId: string,
	person: Person,
	database: Database = db,
): Promise<MemberRemoval | null> {
	const mailboxHashes = [
		...getMailboxHashes(person.email),
		...(await getFormerMailboxes(database, person.id)),
	];
	const rows = await database
		.select()
		.from(tables.organizationMemberRemoval)
		.where(removalRowsOf(organizationId, person, mailboxHashes));
	let last: { at: Date; removal: MemberRemoval | null } | null = null;
	for (const { source, removedAt, endedAt } of rows) {
		const at = endedAt ?? removedAt;
		if (!last || at > last.at) {
			last = { at, removal: endedAt ? null : { source, removedAt } };
		}
	}
	const audited = await findAuditedChange(database, organizationId, person);
	return audited && (!last || audited.removedAt > last.at)
		? audited.source && { ...audited, source: audited.source }
		: (last?.removal ?? null);
}

/**
 * The removal that keeps a person who is not a member from being added, or null
 * when a later invitation lets them return. Read the membership first: a
 * removal commits both changes together.
 */
export async function findMemberRemoval(
	organizationId: string,
	person: Person,
	database: Database = db,
): Promise<MemberRemoval | null> {
	const removal = await getMemberRemoval(organizationId, person, database);
	if (!removal) {
		return null;
	}
	const invite = await database.query.organizationInvite.findFirst({
		where: {
			organizationId: { eq: organizationId },
			email: { eq: person.email.trim().toLowerCase() },
			status: { eq: "pending" },
			createdAt: { gte: removal.removedAt },
			expiresAt: { gt: new Date() },
		},
		columns: { id: true },
	});
	return invite ? null : removal;
}

/**
 * Ends the person's removal, or throws when one now keeps them out. Call in the
 * transaction that adds them, under the organization's membership lock. A
 * directory may add someone again whom it removed itself.
 */
export async function endMemberRemoval(
	tx: Transaction,
	organizationId: string,
	person: Required<Person>,
	addedBy?: "directory",
): Promise<void> {
	const removal = await getMemberRemoval(organizationId, person, tx);
	if (!removal) {
		return;
	}
	if (
		!(addedBy === "directory" && removal.source === "directory") &&
		(await findMemberRemoval(organizationId, person, tx))
	) {
		throw new MemberRemovedError(organizationId);
	}
	const former = await getFormerMailboxes(tx, person.id);
	const current = getMailboxHashes(person.email);
	// A removal may so far only be in the audit log.
	await saveMemberRemoval(tx, [current[0], ...former], {
		organizationId,
		userId: person.id,
		...removal,
	});
	await tx
		.update(tables.organizationMemberRemoval)
		.set({ endedAt: new Date() })
		.where(removalRowsOf(organizationId, person, [...current, ...former]));
}

/**
 * Whether the audit log should say that a removed person was not added. True at
 * most once per person and week, since directories repeat their pushes.
 */
export async function claimRemovalReport(
	organizationId: string,
	person: Person,
	removal: MemberRemoval,
): Promise<boolean> {
	const current = getMailboxHashes(person.email);
	const reportBefore = new Date(Date.now() - REPORT_INTERVAL_MS);
	return await db.transaction(async (tx) => {
		const rowsOfPerson = removalRowsOf(organizationId, person, [
			...current,
			...(await getFormerMailboxes(tx, person.id)),
		]);
		const known = await tx
			.select()
			.from(tables.organizationMemberRemoval)
			.where(rowsOfPerson)
			.for("update");
		if (known.some((row) => row.reportedAt && row.reportedAt >= reportBefore)) {
			return false;
		}
		// A removal may so far only be in the audit log.
		await saveMemberRemoval(tx, [current[0]], {
			organizationId,
			userId: known[0]?.userId ?? person.id,
			...removal,
		});
		const claimed = await tx
			.update(tables.organizationMemberRemoval)
			.set({ reportedAt: new Date() })
			.where(
				and(
					rowsOfPerson,
					or(
						isNull(tables.organizationMemberRemoval.reportedAt),
						lt(tables.organizationMemberRemoval.reportedAt, reportBefore),
					),
				),
			)
			.returning({ id: tables.organizationMemberRemoval.id });
		return claimed.length > 0;
	});
}

/**
 * Keeps the mailbox an account no longer uses, and extends its removals to the
 * new one. Call in the transaction that changes the address.
 */
export async function recordEmailChange(
	tx: Transaction,
	user: Required<Person>,
	newEmail: string,
): Promise<void> {
	const [previous, ...older] = getMailboxHashes(user.email);
	const [next] = getMailboxHashes(newEmail);
	if (previous === next) {
		return;
	}
	await tx
		.insert(tables.userFormerMailbox)
		.values({ userId: user.id, mailboxHash: previous })
		.onConflictDoNothing();
	const removals = await tx
		.select()
		.from(tables.organizationMemberRemoval)
		.where(
			and(
				isNull(tables.organizationMemberRemoval.endedAt),
				removalRowsOf(null, user, [
					previous,
					...older,
					...(await getFormerMailboxes(tx, user.id)),
				]),
			),
		);
	for (const { organizationId, source, removedAt } of removals) {
		await saveMemberRemoval(tx, [next], {
			organizationId,
			userId: user.id,
			source,
			removedAt,
		});
	}
}

/** Call in the transaction that closes the organization. */
export async function deleteMemberRemovals(
	database: Pick<typeof db, "delete">,
	organizationId: string,
): Promise<void> {
	await database
		.delete(tables.organizationMemberRemoval)
		.where(eq(tables.organizationMemberRemoval.organizationId, organizationId));
}

/**
 * The person's last removal or return in the audit log, with a null source for
 * a return. Members who left by themselves were not removed.
 */
async function findAuditedChange(
	database: Database,
	organizationId: string,
	{ id, email }: Person,
): Promise<{ source: RemovalSource | null; removedAt: Date } | null> {
	const mailbox = normalizeEmailForComparison(email);
	const entry = await database.query.auditLog.findFirst({
		where: {
			organizationId: { eq: organizationId },
			action: { in: [...MEMBER_REMOVAL_ACTIONS, ...MEMBER_RETURN_ACTIONS] },
			RAW: ({ action, metadata, userId }, { sql: raw }) => {
				const target = raw`regexp_replace(lower(trim(${metadata}->>'targetUserEmail')), '\\+[^@]*@', '@')`;
				// The same rules as normalizeEmailForComparison.
				const targetMailbox = raw`CASE WHEN ${target} ~ '@(gmail|googlemail)\\.com$' THEN replace(split_part(${target}, '@', 1), '.', '') || '@gmail.com' ELSE ${target} END`;
				return raw`(${metadata}->>'targetUserId' = ${id ?? null} OR ${targetMailbox} = ${mailbox}) AND (${action} <> 'team_member.remove' OR ${metadata}->>'targetUserId' IS DISTINCT FROM ${userId})`;
			},
		},
		orderBy: { createdAt: "desc" },
		columns: { action: true, createdAt: true },
	});
	if (!entry) {
		return null;
	}
	const removedAt = entry.createdAt;
	if (MEMBER_RETURN_ACTIONS.some((action) => action === entry.action)) {
		return { source: null, removedAt };
	}
	return {
		source: entry.action === "team_member.remove" ? "team" : "directory",
		removedAt,
	};
}
