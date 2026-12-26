import {
	and,
	arrayOverlaps,
	eq,
	exists,
	gte,
	inArray,
	isNull,
	ne,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";

import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

import {
	auditLog,
	ORGANIZATION_BLOCK_CATEGORIES,
	organization,
	organizationBlock,
	organizationNote,
	userOrganization,
} from "./schema.js";

import type { db } from "./db.js";
import type {
	OrganizationBlockCategory,
	OrganizationBlockSource,
} from "./schema.js";
import type { AnyColumn, SQL } from "drizzle-orm";

type Executor = Pick<typeof db, "insert">;

/**
 * True unless the row's organization has a block nobody has lifted. An admin
 * block gives the organization the status of a deleted one, but it can be
 * lifted again, so cleanups of deleted organizations must leave it alone.
 */
export function organizationHasNoOpenBlock(organizationId: AnyColumn): SQL {
	return sql`not exists (select 1 from ${organizationBlock} where ${organizationBlock.organizationId} = ${organizationId} and ${organizationBlock.unblockedAt} is null)`;
}

export const ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH = 4000;

/** A block without a valid internal category or comment. */
export class OrganizationBlockDetailsError extends Error {}

export interface OrganizationBlockDetails {
	category: OrganizationBlockCategory;
	internalComment: string;
}

function isCategory(value: unknown): value is OrganizationBlockCategory {
	return (ORGANIZATION_BLOCK_CATEGORIES as readonly unknown[]).includes(value);
}

/** An admin block needs an internal category and a non-empty comment. */
export function assertOrganizationBlockDetails(details: {
	category?: string | null;
	internalComment?: string | null;
}): OrganizationBlockDetails {
	if (!isCategory(details.category)) {
		throw new OrganizationBlockDetailsError(
			"A block needs an internal category",
		);
	}
	const internalComment = details.internalComment?.trim() ?? "";
	if (!internalComment) {
		throw new OrganizationBlockDetailsError(
			"A block needs an internal comment",
		);
	}
	if (internalComment.length > ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH) {
		throw new OrganizationBlockDetailsError(
			`The internal comment is longer than ${ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH} characters`,
		);
	}
	return { category: details.category, internalComment };
}

/** Records a block of an organization; returns the block id. */
export async function recordOrganizationBlock(
	executor: Executor,
	input: {
		organizationId: string;
		category?: string | null;
		internalComment?: string | null;
		source: OrganizationBlockSource;
		customerReason?: string | null;
		blockedByUserId?: string | null;
		parentBlockId?: string | null;
		deactivatedUserIds?: string[];
	},
): Promise<string> {
	const details = assertOrganizationBlockDetails(input);
	const [row] = await executor
		.insert(organizationBlock)
		.values({
			organizationId: input.organizationId,
			category: details.category,
			internalComment: details.internalComment,
			source: input.source,
			customerReason: input.customerReason ?? null,
			blockedByUserId: input.blockedByUserId ?? null,
			parentBlockId: input.parentBlockId ?? null,
			deactivatedUserIds: input.deactivatedUserIds ?? [],
		})
		.returning({ id: organizationBlock.id });
	if (!row) {
		throw new Error("Failed to record the organization block");
	}
	return row.id;
}

type Reader = Pick<typeof db, "select">;

/**
 * Serializes every block, disable, unblock and reason change for the rest of
 * the transaction. They are rare admin actions, and one lock keeps the members
 * they share consistent. Take it before any organization row.
 */
export async function lockOrganizationBlocks(
	executor: Pick<typeof db, "execute">,
): Promise<void> {
	await executor.execute(
		sql`SELECT pg_advisory_xact_lock(hashtext('organization_block'))`,
	);
}

const organizationIsNotActive = sql`coalesce(${organization.status}, 'active') <> 'active'`;

/** An open record of a kind that deactivates members; a disable does not. */
const openDeactivatingBlock = and(
	isNull(organizationBlock.unblockedAt),
	ne(organizationBlock.source, "admin_disable"),
);

/** The organization has an open record of a block. */
function recordedBlock(executor: Reader) {
	return executor
		.select({ id: organizationBlock.id })
		.from(organizationBlock)
		.where(
			and(
				eq(organizationBlock.organizationId, organization.id),
				openDeactivatingBlock,
			),
		);
}

/**
 * The organization is blocked by a block from before block records: it is not
 * active, has no open record of a block, and the latest block, unblock or
 * re-enable in its audit log is a block older than any record (records are
 * written before their entry). Without such an entry, a block reason
 * on an organization that never had a record is the evidence. A child-safety
 * suspension is not a block, nor is an organization its owner deleted.
 */
function blockedBeforeRecords(executor: Reader) {
	return and(
		organizationIsNotActive,
		notExists(recordedBlock(executor)),
		sql`coalesce((
			select ${auditLog.action} = 'organization.block'
				and not exists (
					select 1 from ${organizationBlock}
					where ${organizationBlock.organizationId} = ${organization.id}
						and ${organizationBlock.source} <> 'admin_disable'
						and ${organizationBlock.createdAt} <= ${auditLog.createdAt}
				)
			from ${auditLog}
			where ${auditLog.organizationId} = ${organization.id}
				and (
					${auditLog.action} in ('organization.block', 'organization.unblock')
					or (
						${auditLog.action} = 'organization.update'
						and ${auditLog.metadata} ->> 'newStatus' = 'active'
					)
				)
			order by ${auditLog.createdAt} desc
			limit 1
		), (
			${organization.blockReason} is not null
			and ${organization.blockReason} <> ${CHILD_SAFETY_REVIEW_BLOCK_REASON}
			and not exists (
				select 1 from ${organizationBlock}
				where ${organizationBlock.organizationId} = ${organization.id}
			)
		))`,
	);
}

/** Whether an admin block is in force, with a record or from before records. */
export async function isOrganizationBlocked(
	executor: Reader,
	organizationId: string,
): Promise<boolean> {
	const rows = await executor
		.select({ id: organization.id })
		.from(organization)
		.where(
			and(
				eq(organization.id, organizationId),
				or(
					and(organizationIsNotActive, exists(recordedBlock(executor))),
					blockedBeforeRecords(executor),
				),
			),
		);
	return rows.length > 0;
}

/** A blocked organization that keeps a member deactivated. */
export interface BlockHolder {
	organizationId: string;
	organizationName: string;
	/** Null for a block from before block records. */
	blockId: string | null;
	/** What that block shows its members. */
	customerReason: string | null;
}

/**
 * The blocked organizations that keep each user deactivated: every one the
 * user was a member of when it was blocked, and every one whose open record
 * lists the user. `except` names what an unblock is about to lift.
 */
export async function findBlockHolders(
	executor: Reader,
	userIds: string[],
	except: { blockIds: string[]; organizationIds: string[] },
): Promise<Map<string, BlockHolder[]>> {
	const holders = new Map<string, BlockHolder[]>();
	if (userIds.length === 0) {
		return holders;
	}
	const b = organizationBlock;
	const uo = userOrganization;
	const inForce = and(
		openDeactivatingBlock,
		organizationIsNotActive,
		except.blockIds.length ? notInArray(b.id, except.blockIds) : undefined,
	);
	const holder = {
		organizationId: organization.id,
		organizationName: organization.name,
		blockId: b.id,
		customerReason: b.customerReason,
	};
	const byList = await executor
		.select({ listedUserIds: b.deactivatedUserIds, ...holder })
		.from(b)
		.innerJoin(organization, eq(organization.id, b.organizationId))
		.where(and(arrayOverlaps(b.deactivatedUserIds, userIds), inForce))
		.orderBy(b.createdAt, b.id);
	const byMembership = await executor
		.select({ userId: uo.userId, ...holder })
		.from(uo)
		.innerJoin(organization, eq(organization.id, uo.organizationId))
		.innerJoin(b, eq(b.organizationId, organization.id))
		.where(
			and(inArray(uo.userId, userIds), gte(b.createdAt, uo.createdAt), inForce),
		)
		.orderBy(b.createdAt, b.id);
	const beforeRecords = await executor
		.select({
			userId: uo.userId,
			organizationId: organization.id,
			organizationName: organization.name,
			customerReason: organization.blockReason,
		})
		.from(uo)
		.innerJoin(organization, eq(organization.id, uo.organizationId))
		.where(
			and(
				inArray(uo.userId, userIds),
				except.organizationIds.length
					? notInArray(organization.id, except.organizationIds)
					: undefined,
				blockedBeforeRecords(executor),
			),
		)
		.orderBy(organization.id);

	const add = (userId: string, entry: BlockHolder) => {
		const list = holders.get(userId) ?? [];
		if (!list.some((h) => h.organizationId === entry.organizationId)) {
			list.push(entry);
		}
		holders.set(userId, list);
	};
	for (const { listedUserIds, ...entry } of byList) {
		for (const userId of userIds) {
			if (listedUserIds.includes(userId)) {
				add(userId, entry);
			}
		}
	}
	for (const { userId, ...entry } of byMembership) {
		add(userId, entry);
	}
	for (const { userId, ...entry } of beforeRecords) {
		add(userId, { ...entry, blockId: null });
	}
	return holders;
}

/**
 * Organizations blocked along with this one before block records existed:
 * still blocked that way, and their latest block entry in the audit log names
 * this organization as the one they were blocked with.
 */
export async function findOrganizationsBlockedWithBeforeRecords(
	executor: Reader,
	organizationId: string,
): Promise<string[]> {
	const members = executor
		.select({ userId: userOrganization.userId })
		.from(userOrganization)
		.where(eq(userOrganization.organizationId, organizationId));
	const shared = executor
		.select({ id: userOrganization.organizationId })
		.from(userOrganization)
		.where(inArray(userOrganization.userId, members));
	const rows = await executor
		.select({ id: organization.id })
		.from(organization)
		.where(
			and(
				inArray(organization.id, shared),
				ne(organization.id, organizationId),
				blockedBeforeRecords(executor),
				sql`(
					select ${auditLog.metadata} ->> 'blockedWithOrganizationId'
					from ${auditLog}
					where ${auditLog.organizationId} = ${organization.id}
						and ${auditLog.action} = 'organization.block'
					order by ${auditLog.createdAt} desc
					limit 1
				) = ${organizationId}`,
			),
		)
		.orderBy(organization.id);
	return rows.map((row) => row.id);
}

/** Adds a staff-only note to an organization. */
export async function addOrganizationNote(
	executor: Executor,
	input: {
		organizationId: string;
		body: string;
		category?: OrganizationBlockCategory | null;
		authorUserId?: string | null;
	},
): Promise<string> {
	const body = input.body.trim();
	if (!body) {
		throw new OrganizationBlockDetailsError("A note needs a body");
	}
	const [row] = await executor
		.insert(organizationNote)
		.values({
			organizationId: input.organizationId,
			body: body.slice(0, ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH),
			category: input.category ?? null,
			authorUserId: input.authorUserId ?? null,
		})
		.returning({ id: organizationNote.id });
	if (!row) {
		throw new Error("Failed to add the organization note");
	}
	return row.id;
}
