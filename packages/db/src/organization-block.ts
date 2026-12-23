import { and, eq, isNull } from "drizzle-orm";

import {
	ORGANIZATION_BLOCK_CATEGORIES,
	organizationBlock,
	organizationNote,
} from "./schema.js";

import type { db } from "./db.js";
import type {
	OrganizationBlockCategory,
	OrganizationBlockSource,
} from "./schema.js";

type Executor = Pick<typeof db, "insert">;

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

/**
 * Stamps the organization's open block records as lifted. Bookkeeping only: it
 * changes no organization or member. Run it with the update that lifts the
 * block.
 */
export async function closeOrganizationBlocks(
	executor: Pick<typeof db, "update">,
	input: {
		organizationId: string;
		unblockedByUserId: string;
		unblockComment?: string | null;
	},
): Promise<void> {
	await executor
		.update(organizationBlock)
		.set({
			unblockedAt: new Date(),
			unblockedByUserId: input.unblockedByUserId,
			unblockComment: input.unblockComment?.trim() || null,
		})
		.where(
			and(
				eq(organizationBlock.organizationId, input.organizationId),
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
