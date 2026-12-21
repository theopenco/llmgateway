import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";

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
 * The latest block, unblock or delete entry in the organization's audit log
 * is a block. Every block wrote one before block records existed; re-enable
 * and disable wrote other entries.
 */
const lastStatusEntryIsBlock = sql<boolean>`coalesce((
	select ${auditLog.action} = 'organization.block'
	from ${auditLog}
	where ${auditLog.organizationId} = ${organization.id}
		and ${auditLog.action} in ('organization.block', 'organization.unblock', 'organization.delete')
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
	lastStatusEntryIsBlock,
);

/**
 * Which blocked organizations hold each member deactivated, from block state
 * only, never from reason texts: an open block record that lists the member,
 * or a block from before block records on one of their organizations (only
 * blocks deactivate members, and those blocks deactivated every member).
 * Excluded organizations and records (the ones an unblock lifts) do not count.
 */
export async function findBlockHolders(
	executor: Pick<typeof db, "select">,
	userIds: string[],
	exclude: { organizationIds?: string[]; blockIds?: string[] } = {},
): Promise<Map<string, BlockHolder[]>> {
	const holders = new Map<string, BlockHolder[]>();
	if (userIds.length === 0) {
		return holders;
	}
	const add = (userId: string, holder: BlockHolder) => {
		const list = holders.get(userId) ?? [];
		if (!list.some((h) => h.organizationId === holder.organizationId)) {
			list.push(holder);
		}
		holders.set(userId, list);
	};
	const excludeOrganizationIds = exclude.organizationIds ?? [];
	const excludeBlockIds = exclude.blockIds ?? [];
	const b = organizationBlock;
	const [recorded, legacy] = await Promise.all([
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
					isNull(b.unblockedAt),
					sql`${b.deactivatedUserIds} && ${sql.param(userIds)}::text[]`,
					excludeBlockIds.length
						? notInArray(b.id, excludeBlockIds)
						: undefined,
					excludeOrganizationIds.length
						? notInArray(b.organizationId, excludeOrganizationIds)
						: undefined,
				),
			),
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
	for (const row of recorded) {
		for (const userId of row.userIds) {
			if (wanted.has(userId)) {
				add(userId, row);
			}
		}
	}
	for (const row of legacy) {
		add(row.userId, row);
	}
	return holders;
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
