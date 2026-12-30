import { lockOrganizationMembership } from "@/lib/enterprise-seats.js";

import {
	and,
	arrayOverlaps,
	databaseNow,
	db,
	desc,
	eq,
	inArray,
	isNull,
	MEMBER_REMOVAL_ACTIONS,
	MEMBER_RETURN_ACTIONS,
	ne,
	or,
	saveMemberHistory,
	sql,
	tables,
} from "@llmgateway/db";
import {
	getExternalIdHashes,
	getMailboxAliases,
	getMailboxHashes,
	getMailboxLookupHashes,
} from "@llmgateway/shared/email-comparison";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Database = typeof db | Transaction;
type HistoryRow = typeof tables.organizationMemberHistory.$inferSelect;
type RemovalSource = NonNullable<HistoryRow["source"]>;

/**
 * Who is about to join. A removal applies to someone with the same account, the
 * same directory id, or an address of the removed account.
 */
export interface Person {
	/** Unknown for someone who has no account yet. */
	id?: string;
	/** The address of the account. */
	email: string;
	/** The confirmed address of the login they use now. */
	loginEmail?: string;
	/** The main addresses in the directory's push; empty when it names none. */
	pushedEmails?: string[];
	/** The id the directory (SCIM) has for them, never an empty one. */
	externalId?: string;
}

export type Account = Person & { id: string };

interface MemberRemoval {
	userId: string;
	source: RemovalSource;
	removedAt: Date;
	/** Not set for a removal that only the audit log has. */
	externalIdHash?: string | null;
	reportedAt?: Date | null;
}

/** The last removal or return in the audit log; a return has no source. */
interface AuditedChange {
	userId: string;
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

function getAddresses({ email, loginEmail, pushedEmails = [] }: Person) {
	return [email, ...(loginEmail ? [loginEmail] : []), ...pushedEmails];
}

/** Their directory id, hashed with each secret; empty when none was sent. */
function getOwnIdHashes({ externalId }: Pick<Person, "externalId">): string[] {
	return externalId === undefined ? [] : getExternalIdHashes(externalId);
}

/** What to store of a person's addresses, hashed with the current secret. */
function getStoredAddresses(person: Person) {
	const toHash = (email: string) => getMailboxHashes(email)[0];
	return {
		mailboxHashes: getAddresses(person).map(toHash),
		...(person.pushedEmails?.length && {
			pushedMailboxHashes: person.pushedEmails.map(toHash),
		}),
	};
}

/**
 * Serializes with joins, so that none runs between its check and its insert,
 * and with closing the organization, which deletes what is stored here. Returns
 * false when it is closed.
 */
async function lockOpenOrganization(
	tx: Transaction,
	organizationId: string,
): Promise<boolean> {
	await lockOrganizationMembership(tx, organizationId);
	const [organization] = await tx
		.select({ status: tables.organization.status })
		.from(tables.organization)
		.where(eq(tables.organization.id, organizationId))
		.for("share");
	return !!organization && organization.status !== "deleted";
}

/**
 * Records that a member was removed and revokes the pending invitations to every
 * address known of them, now or earlier. For someone who is not a member any
 * more only those to their current addresses: a former one can have a new owner,
 * who was invited since. Call in the transaction that deletes the membership,
 * before the delete. `pushed` is what the directory sent for them now.
 */
export async function recordMemberRemoval(
	tx: Transaction,
	organizationId: string,
	userId: string,
	source: RemovalSource,
	pushed?: Pick<Person, "pushedEmails" | "externalId">,
): Promise<void> {
	if (!(await lockOpenOrganization(tx, organizationId))) {
		return;
	}
	// An address change at the same time saves its addresses in the same row.
	const user = await tx.query.user.findFirst({
		where: { id: { eq: userId } },
		columns: { email: true },
	});
	if (!user) {
		return;
	}
	const membership = await tx.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		columns: { scimExternalId: true },
	});
	const externalId = pushed?.externalId ?? membership?.scimExternalId;
	const addresses = getStoredAddresses({ ...pushed, email: user.email });
	const known = await saveMemberHistory(tx, {
		organizationId,
		userId,
		...addresses,
		externalIdHash: externalId ? getExternalIdHashes(externalId)[0] : null,
		source,
		removedAt: databaseNow,
	});
	const revoked = [
		...(membership ? known : addresses).mailboxHashes,
		...(known.pushedMailboxHashes ?? []),
	];

	const invites = await tx.query.organizationInvite.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { eq: "pending" },
		},
		columns: { id: true, email: true },
	});
	for (const { id, email } of invites) {
		if (getMailboxLookupHashes(email).some((hash) => revoked.includes(hash))) {
			await tx
				.update(tables.organizationInvite)
				.set({ status: "revoked" })
				.where(eq(tables.organizationInvite.id, id));
		}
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
	const { organizationMemberHistory: row } = tables;
	const externalIds = getOwnIdHashes(person);
	const rows = await database
		.select({
			userId: row.userId,
			externalIdHash: row.externalIdHash,
			source: row.source,
			removedAt: row.removedAt,
			endedAt: row.endedAt,
			reportedAt: row.reportedAt,
		})
		.from(row)
		.where(
			and(
				eq(row.organizationId, organizationId),
				or(
					person.id ? eq(row.userId, person.id) : undefined,
					inArray(row.externalIdHash, externalIds),
					arrayOverlaps(
						row.mailboxHashes,
						getAddresses(person).flatMap(getMailboxLookupHashes),
					),
				),
			),
		);
	const changedAt = ({ endedAt, removedAt }: (typeof rows)[number]) =>
		(endedAt ?? removedAt)?.getTime() ?? 0;
	rows.sort((a, b) => changedAt(b) - changedAt(a));
	// What the organization knows about the person themselves decides. An address
	// alone counts only without that, and then every open removal does.
	const own = rows.find(
		({ userId, externalIdHash }) =>
			userId === person.id || externalIds.includes(externalIdHash ?? ""),
	);
	const audited = await getAuditedChange(
		database,
		organizationId,
		person,
		history,
	);
	const isAuditedOwn = !!audited && audited.userId === person.id;
	const stored =
		own ??
		(isAuditedOwn
			? undefined
			: (rows.find((r) => r.removedAt && !r.endedAt) ??
				rows.find((r) => r.endedAt)));
	// A return ends the stored removal when it happens, so an entry of one does
	// not: it may be written after a newer removal.
	if (
		stored &&
		(!audited?.source || audited.removedAt.getTime() <= changedAt(stored))
	) {
		const { endedAt, source, removedAt, ...rest } = stored;
		return source && removedAt && !endedAt
			? { ...rest, source, removedAt }
			: null;
	}
	return audited?.source ? { ...audited, source: audited.source } : null;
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
	const invites = await findInvites(organizationId, person, database);
	return invites.some((invite) => letsReturn(invite, person, removal))
		? null
		: removal;
}

/**
 * Whether an invitation to an address of the person lets them in despite the
 * removal. One from before it does not for the removed person, but it does for
 * somebody else: it is to an address of their own, as the removal revoked those
 * to the removed person's. One that only the audit log has revoked none, so then
 * only a later invitation does.
 */
export function letsReturn(
	invite: { createdAt: Date },
	person: Person,
	removal: MemberRemoval,
): boolean {
	const isOwn =
		removal.userId === person.id ||
		removal.externalIdHash === undefined ||
		getOwnIdHashes(person).includes(removal.externalIdHash ?? "");
	return !isOwn || invite.createdAt >= removal.removedAt;
}

/**
 * The organization's open invitations to an address of the person: that of the
 * account, of the login they use now, or the one the directory has for them.
 */
export async function findInvites(
	organizationId: string,
	person: Person,
	database: Database = db,
) {
	const hashes = getAddresses(person).flatMap(getMailboxHashes);
	if (person.id && person.pushedEmails?.length === 0) {
		const history = await database.query.organizationMemberHistory.findFirst({
			where: {
				organizationId: { eq: organizationId },
				userId: { eq: person.id },
			},
			columns: { pushedMailboxHashes: true },
		});
		hashes.push(...(history?.pushedMailboxHashes ?? []));
	}
	const invites = await database.query.organizationInvite.findMany({
		where: {
			organizationId: { eq: organizationId },
			status: { eq: "pending" },
			expiresAt: { gt: new Date() },
		},
		columns: { email: true, createdAt: true },
	});
	return invites.filter((invite) =>
		getMailboxHashes(invite.email).some((hash) => hashes.includes(hash)),
	);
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
	const { organizationMemberHistory: row } = tables;
	await saveMemberHistory(tx, {
		source: removal.source,
		removedAt: removal.removedAt,
		organizationId,
		userId: person.id,
		...getStoredAddresses(person),
		// What they came with; that of the removal can be somebody else's.
		externalIdHash: getOwnIdHashes(person)[0],
	});
	await tx
		.update(row)
		.set({ endedAt: databaseNow })
		.where(
			and(eq(row.organizationId, organizationId), eq(row.userId, person.id)),
		);
	// The address is this account's now. Another account's removal stays.
	const taken = getMailboxHashes(person.email);
	await tx
		.update(row)
		.set({
			mailboxHashes: taken.reduce(
				(rest, hash) => sql`array_remove(${rest}, ${hash})`,
				sql`${row.mailboxHashes}`,
			),
		})
		.where(
			and(
				eq(row.organizationId, organizationId),
				ne(row.userId, person.id),
				arrayOverlaps(row.mailboxHashes, taken),
			),
		);
}

/**
 * Keeps the removal for the account that came, with what came with it. Without
 * an account that is the removed one, if the directory's id is the same: an
 * address alone can be somebody else's by now and adds nothing.
 */
export async function keepMemberRemoval(
	organizationId: string,
	person: Person,
	removal: MemberRemoval,
): Promise<void> {
	const isSame =
		!!person.id ||
		getOwnIdHashes(person).includes(removal.externalIdHash ?? "");
	await db.transaction(async (tx) => {
		if (!(await lockOpenOrganization(tx, organizationId))) {
			return;
		}
		await saveMemberHistory(tx, {
			...removal,
			organizationId,
			userId: person.id ?? removal.userId,
			...(isSame
				? {
						...getStoredAddresses(person),
						externalIdHash: getOwnIdHashes(person)[0],
					}
				: { mailboxHashes: [] }),
		});
	});
}

/**
 * Whether the audit log should say that a removed person was not added. True at
 * most once per person and week, since directories repeat their pushes. Also
 * keeps what the person came with.
 */
export async function claimRemovalReport(
	organizationId: string,
	person: Person,
	removal: MemberRemoval,
): Promise<boolean> {
	await keepMemberRemoval(organizationId, person, removal);
	const { organizationMemberHistory: row } = tables;
	const claimed = await db
		.update(row)
		.set({ reportedAt: databaseNow })
		.where(
			and(
				eq(row.organizationId, organizationId),
				eq(row.userId, person.id ?? removal.userId),
				sql`coalesce(${row.reportedAt} < ${databaseNow} - interval '7 days', true)`,
			),
		)
		.returning({ id: row.id });
	return claimed.length > 0;
}

/**
 * Keeps the id and the addresses the directory sent for a member, so that a
 * later removal covers them. Returns false when they are not a member any more.
 */
export async function savePushedIdentity(
	organizationId: string,
	person: Account,
): Promise<boolean> {
	const { userOrganization: membership } = tables;
	return await db.transaction(async (tx) => {
		// A removal either sees what is saved here or is seen by the caller.
		await lockOrganizationMembership(tx, organizationId);
		const isMembership = and(
			eq(membership.userId, person.id),
			eq(membership.organizationId, organizationId),
		);
		const [member] = await tx
			.select({ externalId: membership.scimExternalId })
			.from(membership)
			.innerJoin(tables.user, eq(tables.user.id, membership.userId))
			.where(isMembership)
			// Deleting the account waits, or has ended the membership.
			.for("key share", { of: tables.user });
		if (!member) {
			return false;
		}
		await savePushedAddresses(tx, organizationId, person);
		if (
			person.externalId !== undefined &&
			person.externalId !== member.externalId
		) {
			await tx
				.update(membership)
				.set({ scimExternalId: person.externalId })
				.where(isMembership);
		}
		return true;
	});
}

/** Keeps the main addresses a directory sent for an account. */
export async function savePushedAddresses(
	tx: Transaction,
	organizationId: string,
	person: Account,
): Promise<void> {
	if (person.pushedEmails?.length) {
		await saveMemberHistory(tx, {
			organizationId,
			userId: person.id,
			...getStoredAddresses(person),
		});
	}
}

/**
 * Keeps the previous and the new address for each organization that knows the
 * account. Call in the transaction that changes the address.
 */
export async function recordEmailChange(
	tx: Transaction,
	user: Account,
	newEmail: string,
): Promise<void> {
	const {
		organization,
		userOrganization: membership,
		organizationMemberHistory: row,
	} = tables;
	const organizations = await tx
		.select({ id: organization.id })
		.from(organization)
		.where(
			and(
				or(isNull(organization.status), ne(organization.status, "deleted")),
				or(
					inArray(
						organization.id,
						tx
							.select({ id: membership.organizationId })
							.from(membership)
							.where(eq(membership.userId, user.id)),
					),
					inArray(
						organization.id,
						tx
							.select({ id: row.organizationId })
							.from(row)
							.where(eq(row.userId, user.id)),
					),
				),
			),
		);
	for (const { id } of organizations) {
		await saveMemberHistory(tx, {
			organizationId: id,
			userId: user.id,
			mailboxHashes: [user.email, newEmail].map(
				(email) => getMailboxHashes(email)[0],
			),
		});
	}
}

/** Call in the transaction that closes the organization. */
export async function deleteMemberRemovals(
	database: Pick<typeof db, "delete">,
	organizationId: string,
): Promise<void> {
	await database
		.delete(tables.organizationMemberHistory)
		.where(eq(tables.organizationMemberHistory.organizationId, organizationId));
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

/** The entry that counts, of the account itself if there is one. */
async function getAuditedChange(
	database: Database,
	organizationId: string,
	person: Person,
	history?: AuditedHistory,
): Promise<AuditedChange | null> {
	const change = await findAuditedChange(
		database,
		organizationId,
		person,
		history?.readAt,
	);
	const earlier = history?.change ?? null;
	const isEarlierOwn = !!earlier && earlier.userId === person.id;
	return !change || (isEarlierOwn && change.userId !== person.id)
		? earlier
		: change;
}

/**
 * The person's last removal or return in the audit log, or the last one since a
 * `performance.now()`. Entries about an address only count without one about the
 * account. Members who left by themselves may join again, so that counts as a
 * return.
 */
async function findAuditedChange(
	database: Database,
	organizationId: string,
	person: Person,
	since?: number,
): Promise<AuditedChange | null> {
	const { auditLog: entry } = tables;
	const targetId = sql<string>`${entry.metadata}->>'targetUserId'`;
	const isOwn = sql`(${targetId} = ${person.id ?? null})`;
	// As `getMailboxAliases`, but all dots of a Gmail address are dropped.
	const aliases = getAddresses(person)
		.flatMap(getMailboxAliases)
		.map((email) =>
			email.endsWith("@gmail.com") ? email.replaceAll(".", "") : email,
		);
	const target = sql`lower(${entry.metadata}->>'targetUserEmail')`;
	const targetAlias = sql`CASE WHEN ${target} ~ '@(gmail|googlemail)[.]com$' THEN replace(replace(${target}, '@googlemail.', '@gmail.'), '.', '') ELSE ${target} END`;
	const elapsedMs = since === undefined ? null : performance.now() - since;
	const [found] = await database
		.select({
			action: entry.action,
			removedAt: entry.createdAt,
			actorId: entry.userId,
			userId: targetId,
		})
		.from(entry)
		.where(
			and(
				eq(entry.organizationId, organizationId),
				inArray(entry.action, [
					...MEMBER_REMOVAL_ACTIONS,
					...MEMBER_RETURN_ACTIONS,
				]),
				sql`${targetId} IS NOT NULL`,
				sql`(${isOwn} OR ${targetAlias} IN ${aliases})`,
				elapsedMs === null
					? undefined
					: sql`${entry.createdAt} >= ${databaseNow} - make_interval(secs => ${(elapsedMs + AUDIT_OVERLAP_MS) / 1000})`,
			),
		)
		.orderBy(desc(isOwn), desc(entry.createdAt))
		.limit(1);
	if (!found) {
		return null;
	}
	const { action, removedAt, actorId, userId } = found;
	const isReturn =
		MEMBER_RETURN_ACTIONS.some((name) => name === action) ||
		(action === "team_member.remove" && userId === actorId);
	const source = action === "team_member.remove" ? "team" : "directory";
	return { userId, source: isReturn ? null : source, removedAt };
}
