import { lockOrganizationMembership } from "@/lib/enterprise-seats.js";

import {
	and,
	databaseNow,
	db,
	eq,
	inArray,
	isNull,
	MEMBER_REMOVAL_ACTIONS,
	MEMBER_RETURN_ACTIONS,
	or,
	saveMemberRemoval,
	sql,
	tables,
} from "@llmgateway/db";
import {
	getExternalIdHashes,
	getMailboxHashes,
	normalizeEmailForComparison,
} from "@llmgateway/shared/email-comparison";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Database = typeof db | Transaction;
type RemovalSource =
	(typeof tables.organizationMemberRemoval.$inferSelect)["source"];

export interface Person {
	/** Unknown for someone who has no account yet. */
	id?: string;
	email: string;
	/** Another address of theirs, from the sign-in or the directory's push. */
	otherEmail?: string;
	/** The id the directory (SCIM) has for them. */
	externalId?: string;
}

type Account = Person & { id: string };

interface MemberRemoval {
	source: RemovalSource;
	removedAt: Date;
	externalIdHash: string | null;
}

/** The last removal or return in the audit log; a return has no source. */
interface AuditedChange {
	source: RemovalSource | null;
	removedAt: Date;
}

/** What the audit log said about a person, and when (`performance.now()`). */
export interface AuditedHistory {
	change: AuditedChange | null;
	readAt: number;
}

/** The person was removed while they were being added. */
export class MemberRemovedError extends Error {
	public constructor(public readonly organizationId: string) {
		super("The person was removed from the organization");
		this.name = "MemberRemovedError";
	}
}

// Entries can become visible a little after their own time.
const AUDIT_OVERLAP_MS = 60_000;

function getAddresses({ email, otherEmail }: Person): string[] {
	return otherEmail ? [email, otherEmail] : [email];
}

/** Hashes to look a person up with, of any secret. */
function getLookupHashes(person: Person): string[] {
	return getAddresses(person).flatMap(getMailboxHashes);
}

/** Hashes to store for a person, of the current secret. */
function getStoredHashes(person: Person): string[] {
	return getAddresses(person).map((email) => getMailboxHashes(email)[0]);
}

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

/** The person's rows, by account, directory id or any known mailbox. */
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
			organizationId && person.externalId
				? inArray(
						removal.externalIdHash,
						getExternalIdHashes(person.externalId),
					)
				: undefined,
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
	pushedExternalId?: string,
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
	const membership = await tx.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		columns: { scimExternalId: true },
	});
	const externalId = pushedExternalId ?? membership?.scimExternalId;
	await saveMemberRemoval(tx, [getMailboxHashes(user.email)[0], ...former], {
		organizationId,
		userId,
		source,
		externalIdHash: externalId ? getExternalIdHashes(externalId)[0] : null,
		removedAt: databaseNow,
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

/**
 * The person's last removal, or null when they never were or it has ended. With
 * a `history`, only newer entries of the audit log are read.
 */
export async function getMemberRemoval(
	organizationId: string,
	person: Person,
	history?: AuditedHistory,
	database: Database = db,
): Promise<MemberRemoval | null> {
	const mailboxHashes = [
		...getLookupHashes(person),
		...(await getFormerMailboxes(database, person.id)),
	];
	const rows = await database
		.select()
		.from(tables.organizationMemberRemoval)
		.where(removalRowsOf(organizationId, person, mailboxHashes));
	let last: { at: Date; removal: MemberRemoval | null } | null = null;
	for (const { source, removedAt, endedAt, externalIdHash } of rows) {
		const at = endedAt ?? removedAt;
		if (!last || at > last.at) {
			last = {
				at,
				removal: endedAt ? null : { source, removedAt, externalIdHash },
			};
		}
	}
	const audited =
		(await findAuditedChange(
			database,
			organizationId,
			person,
			history?.readAt,
		)) ?? history?.change;
	if (!audited || (last && audited.removedAt <= last.at)) {
		return last?.removal ?? null;
	}
	return (
		audited.source && {
			source: audited.source,
			removedAt: audited.removedAt,
			externalIdHash: last?.removal?.externalIdHash ?? null,
		}
	);
}

/**
 * The removal that keeps a person who is not a member from being added, or null
 * when a later invitation lets them return. Read the membership first: a
 * removal commits both changes together.
 */
export async function findMemberRemoval(
	organizationId: string,
	person: Person,
	history?: AuditedHistory,
	database: Database = db,
): Promise<MemberRemoval | null> {
	const removal = await getMemberRemoval(
		organizationId,
		person,
		history,
		database,
	);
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
 * transaction that adds them, under the organization's membership lock, with a
 * `history` read before it. A directory may add someone again whom it removed
 * itself.
 */
export async function endMemberRemoval(
	tx: Transaction,
	organizationId: string,
	person: Account,
	history: AuditedHistory,
	addedBy?: "directory",
): Promise<void> {
	const removal = await getMemberRemoval(organizationId, person, history, tx);
	if (!removal) {
		return;
	}
	if (
		!(addedBy === "directory" && removal.source === "directory") &&
		(await findMemberRemoval(organizationId, person, history, tx))
	) {
		throw new MemberRemovedError(organizationId);
	}
	const former = await getFormerMailboxes(tx, person.id);
	// A removal may so far only be in the audit log.
	await saveMemberRemoval(tx, [...getStoredHashes(person), ...former], {
		organizationId,
		userId: person.id,
		...removal,
	});
	await tx
		.update(tables.organizationMemberRemoval)
		.set({ endedAt: databaseNow })
		.where(
			removalRowsOf(organizationId, person, [
				...getLookupHashes(person),
				...former,
			]),
		);
}

/**
 * Whether the audit log should say that a removed person was not added. True at
 * most once per person and week, since directories repeat their pushes. Also
 * extends the removal to the addresses and the directory id they came with.
 */
export async function claimRemovalReport(
	organizationId: string,
	person: Person,
	removal: MemberRemoval,
): Promise<boolean> {
	const { organizationMemberRemoval: row } = tables;
	const externalIdHash = person.externalId
		? getExternalIdHashes(person.externalId)[0]
		: null;
	return await db.transaction(async (tx) => {
		const rowsOfPerson = removalRowsOf(organizationId, person, [
			...getLookupHashes(person),
			...(await getFormerMailboxes(tx, person.id)),
		]);
		const recentlyReported = sql<boolean>`coalesce(${row.reportedAt} >= ${databaseNow} - interval '7 days', false)`;
		const known = await tx
			.select({
				userId: row.userId,
				mailboxHash: row.mailboxHash,
				recentlyReported,
			})
			.from(row)
			.where(rowsOfPerson)
			.for("update");
		const isReported = known.some((entry) => entry.recentlyReported);
		const mailboxes = new Set(known.map(({ mailboxHash }) => mailboxHash));
		// A removal may so far only be in the audit log. Saving a newer one clears
		// `reportedAt`.
		await saveMemberRemoval(
			tx,
			getStoredHashes(person).filter(
				(hash) => !isReported || !mailboxes.has(hash),
			),
			{
				organizationId,
				userId: known[0]?.userId ?? person.id,
				...removal,
			},
		);
		if (externalIdHash) {
			await tx
				.update(row)
				.set({ externalIdHash })
				.where(and(rowsOfPerson, isNull(row.externalIdHash)));
		}
		if (isReported) {
			return false;
		}
		const claimed = await tx
			.update(row)
			.set({ reportedAt: databaseNow })
			.where(and(rowsOfPerson, sql`NOT ${recentlyReported}`))
			.returning({ id: row.id });
		return claimed.length > 0;
	});
}

/**
 * Keeps the mailbox an account no longer uses, and extends its removals to the
 * new one. Call in the transaction that changes the address.
 */
export async function recordEmailChange(
	tx: Transaction,
	user: Account,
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
	for (const {
		organizationId,
		source,
		removedAt,
		externalIdHash,
	} of removals) {
		await saveMemberRemoval(tx, [next], {
			organizationId,
			userId: user.id,
			source,
			removedAt,
			externalIdHash,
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
 * Searches the audit log for a person. That takes long in an organization with
 * many entries, so call it before taking a lock that others wait for.
 */
export async function readAuditedHistory(
	organizationId: string,
	person: Person,
): Promise<AuditedHistory> {
	const readAt = performance.now();
	return {
		change: await findAuditedChange(db, organizationId, person),
		readAt,
	};
}

/**
 * The person's last removal or return in the audit log, or the last one since a
 * `performance.now()`. Members who left by themselves were not removed.
 */
async function findAuditedChange(
	database: Database,
	organizationId: string,
	person: Person,
	since?: number,
): Promise<AuditedChange | null> {
	const mailboxes = getAddresses(person).map(normalizeEmailForComparison);
	const elapsedMs = since === undefined ? null : performance.now() - since;
	const entry = await database.query.auditLog.findFirst({
		where: {
			organizationId: { eq: organizationId },
			action: { in: [...MEMBER_REMOVAL_ACTIONS, ...MEMBER_RETURN_ACTIONS] },
			RAW: ({ action, createdAt, metadata, userId }, { sql: raw }) => {
				const target = raw`regexp_replace(lower(trim(${metadata}->>'targetUserEmail')), '\\+[^@]*@', '@')`;
				// The same rules as normalizeEmailForComparison.
				const targetMailbox = raw`CASE WHEN ${target} ~ '@(gmail|googlemail)\\.com$' THEN replace(split_part(${target}, '@', 1), '.', '') || '@gmail.com' ELSE ${target} END`;
				const recent =
					elapsedMs === null
						? raw`true`
						: raw`${createdAt} >= ${databaseNow} - make_interval(secs => ${(elapsedMs + AUDIT_OVERLAP_MS) / 1000})`;
				return raw`${recent} AND (${metadata}->>'targetUserId' = ${person.id ?? null} OR ${targetMailbox} IN ${mailboxes}) AND (${action} <> 'team_member.remove' OR ${metadata}->>'targetUserId' IS DISTINCT FROM ${userId})`;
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
