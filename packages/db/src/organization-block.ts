import {
	and,
	eq,
	inArray,
	isNotNull,
	isNull,
	notInArray,
	or,
	sql,
} from "drizzle-orm";

import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

import {
	auditLog,
	childSafetyReviewCase,
	ORGANIZATION_BLOCK_CATEGORIES,
	organization,
	organizationBlock,
	organizationNote,
	user,
	userOrganization,
} from "./schema.js";

import type { db } from "./db.js";
import type {
	OrganizationBlockCategory,
	OrganizationBlockSource,
} from "./schema.js";

type Executor = Pick<typeof db, "insert" | "update">;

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

/**
 * Every block path (admin UI, admin API, automated) passes through this: a
 * block needs an internal category and a non-empty internal comment.
 */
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

/**
 * Serializes every block, disable, unblock and reason change (and the
 * backfill script) for the rest of the transaction. They are rare admin
 * actions, and one lock keeps member holds across organizations consistent
 * without lock-order deadlocks. Take it first in the transaction.
 */
export async function lockOrganizationBlocks(
	executor: Pick<typeof db, "execute">,
): Promise<void> {
	await executor.execute(
		sql`SELECT pg_advisory_xact_lock(hashtext('organization_block'))`,
	);
}

/** A blocked organization that keeps a member deactivated. */
export interface BlockHolder {
	organizationId: string;
	organizationName: string;
	/** The reason its block shows; a held member is shown it. */
	customerReason: string | null;
}

/**
 * The organization's audit log shows a block that nothing lifted since: of
 * its block, unblock and re-enable (an update to status active) entries the
 * latest is a block. A disable or delete after a block does not lift it.
 * Every block wrote one before block records existed; without entries, a
 * block reason is the evidence.
 */
export const legacyBlockEvidence = sql<boolean>`coalesce((
	select ${auditLog.action} = 'organization.block'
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
), ${organization.blockReason} is not null)`;

/**
 * An organization still blocked by a block from before block records: not
 * active, no open record, last blocked according to its audit log, and not a
 * child-safety suspension (those never deactivate members).
 */
export const legacyBlockedOrganization = and(
	notInArray(organization.status, ["active"]),
	sql`${organization.blockReason} is distinct from ${CHILD_SAFETY_REVIEW_BLOCK_REASON}`,
	sql`not exists (
		select 1 from ${organizationBlock}
		where ${organizationBlock.organizationId} = ${organization.id}
			and ${organizationBlock.unblockedAt} is null
	)`,
	legacyBlockEvidence,
);

/** Block sources that deactivate the organization's members. */
const DEACTIVATING_SOURCES = [
	"admin",
	"admin_bulk",
	"member_cascade",
	"backfill",
] as const;

/**
 * Which blocked organizations hold each member deactivated, from block state
 * only, never from reason texts: an open record that lists them (the members
 * its block deactivated, or that another block held then; a disable keeps
 * holding those), or a block from before block records (those deactivated
 * every member). `byMembership` also counts an open block that deactivates
 * members as holding every member of its organization: only for members
 * assumed deactivated by a block from before records, whose own block cannot
 * say. Excluded organizations and records (the ones an unblock lifts) do not
 * count.
 */
export async function findBlockHolders(
	executor: Pick<typeof db, "select">,
	userIds: string[],
	exclude: { organizationIds?: string[]; blockIds?: string[] } = {},
	{ byMembership = false }: { byMembership?: boolean } = {},
): Promise<Map<string, BlockHolder[]>> {
	const holders = new Map<string, BlockHolder[]>();
	if (userIds.length === 0) {
		return holders;
	}
	const add = (userId: string, holder: BlockHolder) => {
		const list = holders.get(userId) ?? [];
		if (!list.some((h) => h.organizationId === holder.organizationId)) {
			list.push({
				organizationId: holder.organizationId,
				organizationName: holder.organizationName,
				customerReason: holder.customerReason,
			});
		}
		holders.set(userId, list);
	};
	const excludeOrganizationIds = exclude.organizationIds ?? [];
	const excludeBlockIds = exclude.blockIds ?? [];
	const b = organizationBlock;
	const openBlock = and(
		isNull(b.unblockedAt),
		excludeBlockIds.length ? notInArray(b.id, excludeBlockIds) : undefined,
		excludeOrganizationIds.length
			? notInArray(b.organizationId, excludeOrganizationIds)
			: undefined,
	);
	const [listed, members, legacy] = await Promise.all([
		executor
			.select({
				userIds: b.deactivatedUserIds,
				organizationId: b.organizationId,
				organizationName: organization.name,
				customerReason: b.customerReason,
			})
			.from(b)
			.innerJoin(organization, eq(organization.id, b.organizationId))
			.where(
				and(
					openBlock,
					sql`${b.deactivatedUserIds} && ${sql.param(userIds)}::text[]`,
				),
			),
		byMembership
			? executor
					.select({
						userId: userOrganization.userId,
						organizationId: b.organizationId,
						organizationName: organization.name,
						customerReason: b.customerReason,
					})
					.from(b)
					.innerJoin(organization, eq(organization.id, b.organizationId))
					.innerJoin(
						userOrganization,
						eq(userOrganization.organizationId, b.organizationId),
					)
					.where(
						and(
							openBlock,
							inArray(b.source, [...DEACTIVATING_SOURCES]),
							inArray(userOrganization.userId, userIds),
						),
					)
			: [],
		executor
			.select({
				userId: userOrganization.userId,
				organizationId: organization.id,
				organizationName: organization.name,
				customerReason: organization.blockReason,
			})
			.from(userOrganization)
			.innerJoin(
				organization,
				eq(organization.id, userOrganization.organizationId),
			)
			.where(
				and(
					inArray(userOrganization.userId, userIds),
					excludeOrganizationIds.length
						? notInArray(organization.id, excludeOrganizationIds)
						: undefined,
					legacyBlockedOrganization,
				),
			),
	]);
	const wanted = new Set(userIds);
	for (const row of listed) {
		for (const userId of row.userIds) {
			if (wanted.has(userId)) {
				add(userId, row);
			}
		}
	}
	for (const row of [...members, ...legacy]) {
		add(row.userId, row);
	}
	return holders;
}

/**
 * Members a block from before block records deactivated, as far as the data
 * tells: the organization's deactivated members that had joined by its last
 * block entry older than its first block record. Those blocks deactivated
 * every member, so one deactivated for another reason is included too.
 */
export async function membersOfLegacyBlock(
	executor: Pick<typeof db, "select">,
	organizationId: string,
): Promise<string[]> {
	const rows = await executor
		.select({ id: user.id })
		.from(userOrganization)
		.innerJoin(user, eq(user.id, userOrganization.userId))
		.where(
			and(
				eq(userOrganization.organizationId, organizationId),
				eq(user.status, "deactivated"),
				sql`${userOrganization.createdAt} <= (
					select max(${auditLog.createdAt}) from ${auditLog}
					where ${auditLog.organizationId} = ${organizationId}
						and ${auditLog.action} = 'organization.block'
						and ${auditLog.createdAt} < coalesce((
							select min(${organizationBlock.createdAt}) from ${organizationBlock}
							where ${organizationBlock.organizationId} = ${organizationId}
						), 'infinity')
				)`,
			),
		);
	return rows.map((row) => row.id);
}

/**
 * Organizations blocked along with `organizationId` by a block from before
 * block records: still blocked that way, and their latest block entry in the
 * audit log names it as the organization they were blocked with.
 */
export async function findLegacyCascadeOrganizations(
	executor: Pick<typeof db, "select">,
	organizationId: string,
): Promise<string[]> {
	const shared = executor
		.select({ id: userOrganization.organizationId })
		.from(userOrganization)
		.where(
			inArray(
				userOrganization.userId,
				executor
					.select({ id: userOrganization.userId })
					.from(userOrganization)
					.where(eq(userOrganization.organizationId, organizationId)),
			),
		);
	const rows = await executor
		.select({ id: organization.id })
		.from(organization)
		.where(
			and(
				inArray(organization.id, shared),
				sql`${organization.id} <> ${organizationId}`,
				legacyBlockedOrganization,
				sql`(
					select ${auditLog.metadata} ->> 'blockedWithOrganizationId'
					from ${auditLog}
					where ${auditLog.organizationId} = ${organization.id}
						and ${auditLog.action} = 'organization.block'
					order by ${auditLog.createdAt} desc
					limit 1
				) = ${organizationId}`,
			),
		);
	return rows.map((row) => row.id);
}

/**
 * A review case holds a suspension of its organization: confirmed, or open
 * with an automatic suspension. The one definition of "suspended" for the
 * admin routes, the review queue, the owner restriction and the backfill; a
 * suspension made before block records, or overwritten by an admin block,
 * still counts, and the queue lifts every one it holds.
 */
export const caseHoldsSuspension = or(
	eq(childSafetyReviewCase.status, "suspended"),
	and(
		eq(childSafetyReviewCase.status, "open"),
		isNotNull(childSafetyReviewCase.suspendedAt),
	),
);

/** Organizations a review case holds suspended (caseHoldsSuspension). */
export async function childSafetySuspendedOrganizations(
	executor: Pick<typeof db, "select">,
	organizationIds: string[],
): Promise<Set<string>> {
	if (organizationIds.length === 0) {
		return new Set();
	}
	const c = childSafetyReviewCase;
	const rows = await executor
		.select({ id: c.organizationId })
		.from(c)
		.where(
			and(inArray(c.organizationId, organizationIds), caseHoldsSuspension),
		);
	return new Set(rows.map((row) => row.id));
}

/** Status and reason of a suspension; the owner restriction matches them. */
const SUSPENDED_STATE = {
	status: "inactive",
	blockReason: CHILD_SAFETY_REVIEW_BLOCK_REASON,
} as const;

type StateWriter = Pick<typeof db, "select" | "update">;

/**
 * Locks the organizations' rows in id order. Every path that changes an
 * organization's block state takes them before it reads the review cases,
 * as a review decision locks its organization before its case, so the cases
 * read are the committed ones. Must run inside a transaction.
 */
export async function lockOrganizationRows(
	executor: Pick<typeof db, "select">,
	organizationIds: string[],
): Promise<void> {
	if (organizationIds.length === 0) {
		return;
	}
	await executor
		.select({ id: organization.id })
		.from(organization)
		.where(inArray(organization.id, organizationIds))
		.orderBy(organization.id)
		.for("update");
}

/**
 * Every admin block, disable, cascade, unblock and reason change writes an
 * organization's status and visible reason through the three functions
 * below, so none of them changes a child-safety suspension: a suspended
 * organization keeps (or gets back) the suspension state. Returns the
 * suspended ones. Callers pass a transaction.
 */
async function writeState(
	executor: StateWriter,
	organizationIds: string[],
	state: {
		status?: "active" | "inactive" | "deleted";
		blockReason: string | null;
	},
	only?: ReturnType<typeof and>,
): Promise<string[]> {
	if (organizationIds.length === 0) {
		return [];
	}
	// A decision committed while this waited is read below.
	await lockOrganizationRows(executor, organizationIds);
	const suspended = [
		...(await childSafetySuspendedOrganizations(executor, organizationIds)),
	];
	const others = organizationIds.filter((id) => !suspended.includes(id));
	if (others.length > 0) {
		await executor
			.update(organization)
			.set(state)
			.where(and(inArray(organization.id, others), only));
	}
	if (suspended.length > 0) {
		await executor
			.update(organization)
			.set(SUSPENDED_STATE)
			.where(inArray(organization.id, suspended));
	}
	return suspended;
}

/** Marks organizations blocked, except a child-safety suspension's state. */
export async function writeBlockedState(
	executor: StateWriter,
	organizationIds: string[],
	state: { status: "inactive" | "deleted"; blockReason: string | null },
): Promise<string[]> {
	return await writeState(executor, organizationIds, state);
}

/**
 * Marks organizations active again, except child-safety suspensions, which
 * go back to the suspension state. Returns those.
 */
export async function writeUnblockedState(
	executor: StateWriter,
	organizationIds: string[],
): Promise<string[]> {
	return await writeState(executor, organizationIds, {
		status: "active",
		blockReason: null,
	});
}

/** Changes the visible reason of blocked organizations, never a suspension's. */
export async function writeBlockReason(
	executor: StateWriter,
	organizationIds: string[],
	blockReason: string,
): Promise<string[]> {
	return await writeState(
		executor,
		organizationIds,
		{ blockReason },
		notInArray(organization.status, ["active"]),
	);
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

/** Closes the organization's open blocks from one source (e.g. a review). */
export async function closeOrganizationBlocksBySource(
	executor: Executor,
	input: {
		organizationId: string;
		source: OrganizationBlockSource;
		unblockedByUserId: string | null;
		unblockComment: string;
		now?: Date;
	},
): Promise<void> {
	await executor
		.update(organizationBlock)
		.set({
			unblockedAt: input.now ?? new Date(),
			unblockedByUserId: input.unblockedByUserId,
			unblockComment: input.unblockComment,
		})
		.where(
			and(
				eq(organizationBlock.organizationId, input.organizationId),
				eq(organizationBlock.source, input.source),
				isNull(organizationBlock.unblockedAt),
			),
		);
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
