import { HTTPException } from "hono/http-exception";

import {
	EnterpriseSeatLimitError,
	withEnterpriseSeatsForActivation,
} from "@/lib/enterprise-seats.js";

import { logAuditEvent, logPlatformAuditEvent } from "@llmgateway/audit";
import {
	and,
	assertOrganizationBlockDetails,
	db,
	eq,
	inArray,
	invalidateOrganizationsCache,
	isNull,
	notInArray,
	OrganizationBlockDetailsError,
	sql,
	tables,
} from "@llmgateway/db";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

import type { OrganizationBlockDetails } from "@llmgateway/db";
import type { AccountBlockReason } from "@llmgateway/shared/account-block";

export interface BlockActor {
	id: string;
	email: string;
}

/** The internal category and comment of a block, or HTTP 400. */
export function requireBlockDetails(details: {
	category?: string | null;
	internalComment?: string | null;
}): OrganizationBlockDetails {
	try {
		return assertOrganizationBlockDetails(details);
	} catch (error) {
		if (error instanceof OrganizationBlockDetailsError) {
			throw new HTTPException(400, { message: error.message });
		}
		throw error;
	}
}

type BlockRow = typeof tables.organizationBlock.$inferSelect;

/**
 * The organization's open blocks, plus the open blocks of the organizations
 * blocked with them because only the blocked members belonged to them.
 */
async function loadOpenBlocks(
	organizationId: string,
): Promise<{ own: BlockRow[]; cascaded: BlockRow[] }> {
	const b = tables.organizationBlock;
	const own = await db
		.select()
		.from(b)
		.where(and(eq(b.organizationId, organizationId), isNull(b.unblockedAt)));
	const cascaded = own.length
		? await db
				.select()
				.from(b)
				.where(
					and(
						inArray(
							b.parentBlockId,
							own.map((block) => block.id),
						),
						isNull(b.unblockedAt),
					),
				)
		: [];
	return { own, cascaded };
}

/**
 * Members a legacy block deactivated: blocks from before block records set
 * the organization's reason on each member, so a member deactivated with the
 * same reason was deactivated by it. Without a reason there is no telling.
 */
async function legacyBlockedMembers(org: {
	id: string;
	blockReason: string | null;
}): Promise<string[]> {
	if (!org.blockReason) {
		return [];
	}
	const rows = await db
		.select({ id: tables.user.id })
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.user.id, tables.userOrganization.userId))
		.where(
			and(
				eq(tables.userOrganization.organizationId, org.id),
				eq(tables.user.status, "deactivated"),
				eq(tables.user.blockReason, org.blockReason),
			),
		);
	return rows.map((row) => row.id);
}

function assertBlockedOrganization(
	org: { status: string | null; blockReason: string | null } | undefined,
): asserts org is { status: string | null; blockReason: string | null } {
	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
	// Lifted only through the review queue, which audits the decision.
	if (org.blockReason === CHILD_SAFETY_REVIEW_BLOCK_REASON) {
		throw new HTTPException(409, {
			message:
				"Organization is suspended pending child-safety review; restore it from the review queue",
		});
	}
	if ((org.status ?? "active") === "active") {
		throw new HTTPException(409, { message: "Organization is not blocked" });
	}
}

export interface UnblockOutcome {
	restoredOrganizationIds: string[];
	restoredUserIds: string[];
	/** Members left deactivated: another block holds them, or another reason. */
	stillDeactivatedUserIds: string[];
}

/**
 * Unblocks an organization in one action: re-activates it and the
 * organizations blocked with it, re-activates the members its blocks
 * deactivated (never members deactivated for another reason or still held by
 * another open block), clears their visible reason, closes the blocks and
 * audits it. Cancelled subscriptions stay cancelled.
 */
export async function unblockOrganization(
	organizationId: string,
	actor: BlockActor,
	internalComment: string | null | undefined,
): Promise<UnblockOutcome> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
		columns: { id: true, name: true, status: true, blockReason: true },
	});
	assertBlockedOrganization(org);
	const comment = internalComment?.trim();
	if (!comment) {
		throw new HTTPException(400, {
			message: "An unblock needs an internal comment",
		});
	}

	const { own, cascaded } = await loadOpenBlocks(organizationId);
	const closing = [...own, ...cascaded];
	const closingIds = closing.map((block) => block.id);
	const candidateUserIds = [
		...new Set(
			own.length
				? closing.flatMap((block) => block.deactivatedUserIds)
				: await legacyBlockedMembers({
						id: organizationId,
						blockReason: org.blockReason,
					}),
		),
	];

	const b = tables.organizationBlock;
	const held = candidateUserIds.length
		? await db
				.select({ userIds: b.deactivatedUserIds })
				.from(b)
				.where(
					and(
						isNull(b.unblockedAt),
						closingIds.length ? notInArray(b.id, closingIds) : undefined,
						sql`${b.deactivatedUserIds} && ${sql.param(candidateUserIds)}::text[]`,
					),
				)
		: [];
	const heldUserIds = new Set(held.flatMap((row) => row.userIds));
	const restorableUserIds = candidateUserIds.filter(
		(id) => !heldUserIds.has(id),
	);
	const cascadedOrganizationIds = [
		...new Set(cascaded.map((block) => block.organizationId)),
	].filter((id) => id !== organizationId);

	const now = new Date();
	let outcome: { organizationIds: string[]; userIds: string[] };
	try {
		outcome = await withEnterpriseSeatsForActivation(
			organizationId,
			async (tx) => {
				await tx
					.update(tables.organization)
					.set({ status: "active", blockReason: null })
					.where(eq(tables.organization.id, organizationId));
				// Organizations blocked with it, unless since deleted otherwise.
				const organizations = cascadedOrganizationIds.length
					? await tx
							.update(tables.organization)
							.set({ status: "active", blockReason: null })
							.where(
								and(
									inArray(tables.organization.id, cascadedOrganizationIds),
									eq(tables.organization.status, "deleted"),
								),
							)
							.returning({ id: tables.organization.id })
					: [];
				const users = restorableUserIds.length
					? await tx
							.update(tables.user)
							.set({ status: "active", blockReason: null })
							.where(
								and(
									inArray(tables.user.id, restorableUserIds),
									eq(tables.user.status, "deactivated"),
								),
							)
							.returning({ id: tables.user.id })
					: [];
				if (closingIds.length) {
					await tx
						.update(b)
						.set({
							unblockedAt: now,
							unblockedByUserId: actor.id,
							unblockComment: comment,
						})
						.where(inArray(b.id, closingIds));
				}
				return {
					organizationIds: [
						...new Set([organizationId, ...organizations.map((o) => o.id)]),
					],
					userIds: users.map((user) => user.id),
				};
			},
		);
	} catch (error) {
		if (error instanceof EnterpriseSeatLimitError) {
			throw new HTTPException(409, { message: error.message });
		}
		throw error;
	}

	await invalidateOrganizationsCache(outcome.organizationIds);

	const members = await db
		.select({ id: tables.user.id })
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.user.id, tables.userOrganization.userId))
		.where(
			and(
				eq(tables.userOrganization.organizationId, organizationId),
				eq(tables.user.status, "deactivated"),
			),
		);

	// The customer audit log gets the fact, never the internal comment.
	for (const id of outcome.organizationIds) {
		await logAuditEvent({
			organizationId: id,
			userId: actor.id,
			action: "organization.unblock",
			resourceType: "organization",
			resourceId: id,
			metadata: {
				...(id === organizationId ? { resourceName: org.name } : {}),
				previousStatus: id === organizationId ? org.status : "deleted",
				restoredUserCount: outcome.userIds.length,
				...(id === organizationId
					? {}
					: { unblockedWithOrganizationId: organizationId }),
				source: "admin",
			},
		});
	}
	await logPlatformAuditEvent({
		userId: actor.id,
		action: "organization.unblock",
		resourceType: "organization",
		resourceId: organizationId,
		metadata: {
			actorEmail: actor.email,
			organizationId,
			blockIds: closingIds,
			organizationIds: outcome.organizationIds,
			restoredUserIds: outcome.userIds,
			comment,
		},
	});

	return {
		restoredOrganizationIds: outcome.organizationIds,
		restoredUserIds: outcome.userIds,
		stillDeactivatedUserIds: members.map((member) => member.id),
	};
}

/**
 * Changes the customer-visible reason of a blocked organization without
 * unblocking it: the organization, the organizations blocked with it and the
 * members its blocks deactivated show the new reason together.
 */
export async function updateOrganizationBlockReason(
	organizationId: string,
	actor: BlockActor,
	reason: AccountBlockReason,
): Promise<{ organizationIds: string[]; userIds: string[] }> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
		columns: { id: true, status: true, blockReason: true },
	});
	assertBlockedOrganization(org);

	const { own, cascaded } = await loadOpenBlocks(organizationId);
	const closing = [...own, ...cascaded];
	const userIds = [
		...new Set(
			own.length
				? closing.flatMap((block) => block.deactivatedUserIds)
				: await legacyBlockedMembers({
						id: organizationId,
						blockReason: org.blockReason,
					}),
		),
	];
	const organizationIds = [
		...new Set([
			organizationId,
			...cascaded.map((block) => block.organizationId),
		]),
	];

	const updatedUserIds = await db.transaction(async (tx) => {
		await tx
			.update(tables.organization)
			.set({ blockReason: reason })
			.where(
				and(
					inArray(tables.organization.id, organizationIds),
					notInArray(tables.organization.status, ["active"]),
				),
			);
		if (closing.length) {
			await tx
				.update(tables.organizationBlock)
				.set({ customerReason: reason })
				.where(
					inArray(
						tables.organizationBlock.id,
						closing.map((block) => block.id),
					),
				);
		}
		if (userIds.length === 0) {
			return [];
		}
		const users = await tx
			.update(tables.user)
			.set({ blockReason: reason })
			.where(
				and(
					inArray(tables.user.id, userIds),
					eq(tables.user.status, "deactivated"),
				),
			)
			.returning({ id: tables.user.id });
		return users.map((user) => user.id);
	});

	await invalidateOrganizationsCache(organizationIds);

	await logAuditEvent({
		organizationId,
		userId: actor.id,
		action: "organization.update",
		resourceType: "organization",
		resourceId: organizationId,
		metadata: {
			changes: { blockReason: { old: org.blockReason, new: reason } },
			source: "admin",
		},
	});
	await logPlatformAuditEvent({
		userId: actor.id,
		action: "organization.block_reason.update",
		resourceType: "organization",
		resourceId: organizationId,
		metadata: {
			actorEmail: actor.email,
			organizationId,
			blockIds: closing.map((block) => block.id),
			organizationIds,
			previousReason: org.blockReason,
			reason,
		},
	});

	return { organizationIds, userIds: updatedUserIds };
}
