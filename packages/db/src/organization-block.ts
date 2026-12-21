import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";

import {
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

/**
 * Members held by a block from before block records: deactivated with the
 * reason of a blocked organization of theirs that has no open record.
 * Organizations in `excludeOrganizationIds` (being unblocked, or whose
 * reason is being changed) do not count.
 */
export async function legacyHeldMembers(
	executor: Pick<typeof db, "select">,
	memberUserIds: string[],
	excludeOrganizationIds: string[] = [],
): Promise<Set<string>> {
	if (memberUserIds.length === 0) {
		return new Set();
	}
	const rows = await executor
		.select({ userId: user.id, organizationId: organization.id })
		.from(userOrganization)
		.innerJoin(user, eq(user.id, userOrganization.userId))
		.innerJoin(
			organization,
			eq(organization.id, userOrganization.organizationId),
		)
		.where(
			and(
				inArray(user.id, memberUserIds),
				eq(user.status, "deactivated"),
				notInArray(organization.status, ["active"]),
				eq(organization.blockReason, user.blockReason),
				excludeOrganizationIds.length
					? notInArray(organization.id, excludeOrganizationIds)
					: undefined,
			),
		);
	const organizationIds = [...new Set(rows.map((row) => row.organizationId))];
	const recorded = organizationIds.length
		? await executor
				.select({ organizationId: organizationBlock.organizationId })
				.from(organizationBlock)
				.where(
					and(
						isNull(organizationBlock.unblockedAt),
						inArray(organizationBlock.organizationId, organizationIds),
					),
				)
		: [];
	const recordedIds = new Set(recorded.map((row) => row.organizationId));
	return new Set(
		rows
			.filter((row) => !recordedIds.has(row.organizationId))
			.map((row) => row.userId),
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
