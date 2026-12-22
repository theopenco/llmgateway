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
	childSafetySuspendedOrganizations,
	findBlockHolders,
	findLegacyCascadeOrganizations,
	inArray,
	invalidateOrganizationsCache,
	isNull,
	lockOrganizationBlocks,
	lte,
	membersOfLegacyBlock,
	notInArray,
	OrganizationBlockDetailsError,
	tables,
	writeBlockReason,
	writeUnblockedState,
} from "@llmgateway/db";

import type { BlockHolder, OrganizationBlockDetails } from "@llmgateway/db";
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
type Reader = Pick<typeof db, "select">;
type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A member another blocked organization keeps deactivated. */
export interface HeldMember {
	userId: string;
	heldBy: BlockHolder[];
}

/**
 * Restoring would leave members deactivated because another blocked
 * organization holds them. The admin unblocks that one too, or confirms
 * keeping them deactivated.
 */
export class MembersHeldError extends Error {
	public constructor(public readonly held: HeldMember[]) {
		const organizations = new Map<string, string>();
		for (const member of held) {
			for (const holder of member.heldBy) {
				organizations.set(holder.organizationId, holder.organizationName);
			}
		}
		super(
			`${held.length} member(s) would stay deactivated: still held by the block of ${[
				...organizations,
			]
				.map(([id, name]) => `"${name}" (${id})`)
				.join(
					", ",
				)}. Unblock that organization too, or confirm to keep them deactivated.`,
		);
	}
}

/**
 * The organization's open blocks, plus the open blocks of the organizations
 * blocked with them because only the blocked members belonged to them.
 */
async function loadOpenBlocks(
	executor: Reader,
	organizationId: string,
): Promise<{ own: BlockRow[]; cascaded: BlockRow[] }> {
	const b = tables.organizationBlock;
	const own = await executor
		.select()
		.from(b)
		.where(and(eq(b.organizationId, organizationId), isNull(b.unblockedAt)));
	const cascaded = own.length
		? await executor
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

/** Deactivated members of the organizations, optionally only early ones. */
async function deactivatedMembers(
	executor: Reader,
	organizationIds: string[],
	joinedBy?: Date,
): Promise<string[]> {
	if (organizationIds.length === 0) {
		return [];
	}
	const rows = await executor
		.select({ id: tables.user.id })
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.user.id, tables.userOrganization.userId))
		.where(
			and(
				inArray(tables.userOrganization.organizationId, organizationIds),
				eq(tables.user.status, "deactivated"),
				joinedBy ? lte(tables.userOrganization.createdAt, joinedBy) : undefined,
			),
		);
	return [...new Set(rows.map((row) => row.id))];
}

/**
 * Members of an organization being blocked that a block already keeps
 * deactivated (see findBlockHolders). A new block holds them too, so they
 * stay deactivated until the last block holding them is lifted.
 */
export async function membersHeldByBlocks(
	executor: Reader,
	memberUserIds: string[],
): Promise<string[]> {
	if (memberUserIds.length === 0) {
		return [];
	}
	const holders = await findBlockHolders(executor, memberUserIds);
	const deactivated = await executor
		.select({ id: tables.user.id })
		.from(tables.user)
		.where(
			and(
				inArray(tables.user.id, memberUserIds),
				eq(tables.user.status, "deactivated"),
			),
		);
	return deactivated.map((row) => row.id).filter((id) => holders.has(id));
}

function assertBlockedOrganization(
	org: { status: string | null; blockReason: string | null } | undefined,
): asserts org is { status: string | null; blockReason: string | null } {
	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
	if ((org.status ?? "active") === "active") {
		throw new HTTPException(409, { message: "Organization is not blocked" });
	}
}

/**
 * A child-safety suspension is lifted only through the review queue, which
 * audits the decision (childSafetySuspendedOrganizations). An organization
 * lifted along with another goes back to the suspension state instead
 * (writeUnblockedState).
 */
async function assertNotUnderChildSafetyReview(
	executor: Reader,
	organizationId: string,
): Promise<void> {
	const suspended = await childSafetySuspendedOrganizations(executor, [
		organizationId,
	]);
	if (suspended.size > 0) {
		throw new HTTPException(409, {
			message:
				"Organization is suspended pending child-safety review; restore it from the review queue",
		});
	}
}

/**
 * Reactivates the candidates no other block holds and clears their reason:
 * the members the lifted records list, and the members assumed deactivated by
 * a block from before records (every deactivated member). Held ones stay
 * deactivated and are shown the reason of a block holding them; without
 * `keepHeldMembers` they refuse the whole action.
 */
async function restoreMembers(
	tx: DbTransaction,
	candidates: { listed: string[]; assumed: string[] },
	exclude: { organizationIds: string[]; blockIds: string[] },
	keepHeldMembers: boolean,
): Promise<{ restoredUserIds: string[]; heldUserIds: string[] }> {
	const candidateUserIds = [
		...new Set([...candidates.listed, ...candidates.assumed]),
	];
	const holders = await findBlockHolders(tx, candidateUserIds, exclude);
	// A block from before records cannot say whom it deactivated, so any open
	// block of another organization of theirs holds those members.
	const assumedOnly = candidates.assumed.filter(
		(id) => !candidates.listed.includes(id),
	);
	for (const [userId, heldBy] of await findBlockHolders(
		tx,
		assumedOnly,
		exclude,
		{ byMembership: true },
	)) {
		const known = holders.get(userId) ?? [];
		holders.set(userId, [
			...known,
			...heldBy.filter(
				(h) => !known.some((k) => k.organizationId === h.organizationId),
			),
		]);
	}
	const held = candidateUserIds.flatMap((userId) => {
		const heldBy = holders.get(userId);
		return heldBy ? [{ userId, heldBy }] : [];
	});
	if (held.length > 0 && !keepHeldMembers) {
		throw new MembersHeldError(held);
	}
	const restorable = candidateUserIds.filter((id) => !holders.has(id));
	const restored: { id: string }[] = restorable.length
		? await tx
				.update(tables.user)
				.set({ status: "active", blockReason: null })
				.where(
					and(
						inArray(tables.user.id, restorable),
						eq(tables.user.status, "deactivated"),
					),
				)
				.returning({ id: tables.user.id })
		: [];
	for (const member of held) {
		const reason = member.heldBy.find((h) => h.customerReason)?.customerReason;
		if (reason) {
			await tx
				.update(tables.user)
				.set({ blockReason: reason })
				.where(eq(tables.user.id, member.userId));
		}
	}
	return {
		restoredUserIds: restored.map((row) => row.id),
		heldUserIds: held.map((member) => member.userId),
	};
}

export interface UnblockOutcome {
	restoredOrganizationIds: string[];
	/** Lifted along with it, but still suspended for child-safety review. */
	stillSuspendedOrganizationIds: string[];
	restoredUserIds: string[];
	/** Kept deactivated because another blocked organization holds them. */
	heldUserIds: string[];
	/** Members left deactivated: another block holds them, or another reason. */
	stillDeactivatedUserIds: string[];
}

/**
 * Unblocks an organization in one action: re-activates it and the
 * organizations blocked with it (by record, or for blocks from before block
 * records by their audit entry), re-activates the members those blocks
 * deactivated unless another blocked organization still holds them, clears
 * their visible reason, closes the blocks and audits it. Members another
 * block holds refuse the unblock unless `keepHeldMembers` is set. Cancelled
 * subscriptions stay cancelled.
 */
export async function unblockOrganization(
	organizationId: string,
	actor: BlockActor,
	internalComment: string | null | undefined,
	{ keepHeldMembers = false }: { keepHeldMembers?: boolean } = {},
): Promise<UnblockOutcome> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
		columns: { id: true, name: true, status: true, blockReason: true },
	});
	assertBlockedOrganization(org);
	await assertNotUnderChildSafetyReview(db, organizationId);
	const comment = internalComment?.trim();
	if (!comment) {
		throw new HTTPException(400, {
			message: "An unblock needs an internal comment",
		});
	}

	const now = new Date();
	let outcome: {
		organizationIds: string[];
		suspendedOrganizationIds: string[];
		/** Every organization one of whose blocks this closes. */
		closedOrganizationIds: string[];
		restoredUserIds: string[];
		heldUserIds: string[];
		blockIds: string[];
	};
	try {
		outcome = await withEnterpriseSeatsForActivation(
			organizationId,
			async (tx) => {
				// Serializes with every block, so the holds read here stay true.
				await lockOrganizationBlocks(tx);
				const [locked] = await tx
					.select({
						status: tables.organization.status,
						blockReason: tables.organization.blockReason,
					})
					.from(tables.organization)
					.where(eq(tables.organization.id, organizationId))
					.for("update");
				assertBlockedOrganization(locked);
				await assertNotUnderChildSafetyReview(tx, organizationId);

				const { own, cascaded } = await loadOpenBlocks(tx, organizationId);
				const closing = [...own, ...cascaded];
				const closingIds = closing.map((block) => block.id);
				const b = tables.organizationBlock;
				const cascadedOrganizationIds = [
					...new Set(cascaded.map((block) => block.organizationId)),
				].filter((id) => id !== organizationId);
				// An organization blocked with this one that was also blocked on its
				// own stays blocked; only its cascade record closes.
				const independentlyBlocked = cascadedOrganizationIds.length
					? await tx
							.select({ organizationId: b.organizationId })
							.from(b)
							.where(
								and(
									isNull(b.unblockedAt),
									notInArray(b.id, closingIds),
									inArray(b.organizationId, cascadedOrganizationIds),
								),
							)
					: [];
				const stillBlocked = new Set(
					independentlyBlocked.map((row) => row.organizationId),
				);
				const restorableOrganizationIds = cascadedOrganizationIds.filter(
					(id) => !stillBlocked.has(id),
				);
				// Blocked with it before block records existed.
				const legacyCascadeIds = (
					await findLegacyCascadeOrganizations(tx, organizationId)
				).filter((id) => !cascadedOrganizationIds.includes(id));
				const liftedOrganizationIds = [
					organizationId,
					...restorableOrganizationIds,
					...legacyCascadeIds,
				];

				// A block from before block records deactivated every member.
				const members = await restoreMembers(
					tx,
					{
						listed: closing.flatMap((block) => block.deactivatedUserIds),
						assumed: await deactivatedMembers(tx, [
							...(own.length ? [] : [organizationId]),
							...legacyCascadeIds,
						]),
					},
					{ organizationIds: liftedOrganizationIds, blockIds: closingIds },
					keepHeldMembers,
				);

				// Organizations blocked with it that are still blocked; a
				// child-safety suspension among them stays suspended.
				const stillBlockedCascades = restorableOrganizationIds.length
					? await tx
							.select({ id: tables.organization.id })
							.from(tables.organization)
							.where(
								and(
									inArray(tables.organization.id, restorableOrganizationIds),
									notInArray(tables.organization.status, ["active"]),
								),
							)
					: [];
				const lifted = [
					organizationId,
					...stillBlockedCascades.map((o) => o.id),
					...legacyCascadeIds,
				];
				const suspended = await writeUnblockedState(tx, lifted);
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
					organizationIds: lifted.filter((id) => !suspended.includes(id)),
					suspendedOrganizationIds: suspended,
					closedOrganizationIds: [
						...new Set([...lifted, ...cascadedOrganizationIds]),
					],
					...members,
					blockIds: closingIds,
				};
			},
		);
	} catch (error) {
		if (error instanceof EnterpriseSeatLimitError) {
			throw new HTTPException(409, { message: error.message });
		}
		throw error;
	}

	await invalidateOrganizationsCache([
		...outcome.organizationIds,
		...outcome.suspendedOrganizationIds,
	]);

	const stillDeactivated = await deactivatedMembers(db, [organizationId]);

	// The customer audit log gets the fact, never the internal comment: one
	// entry per organization whose block this lifts, also one another block
	// still holds, so its log shows which block is in force.
	for (const id of outcome.closedOrganizationIds) {
		await logAuditEvent({
			organizationId: id,
			userId: actor.id,
			action: "organization.unblock",
			resourceType: "organization",
			resourceId: id,
			metadata: {
				...(id === organizationId ? { resourceName: org.name } : {}),
				previousStatus: id === organizationId ? org.status : "deleted",
				restoredUserCount: outcome.restoredUserIds.length,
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
			blockIds: outcome.blockIds,
			organizationIds: outcome.organizationIds,
			restoredUserIds: outcome.restoredUserIds,
			heldUserIds: outcome.heldUserIds,
			comment,
		},
	});

	return {
		restoredOrganizationIds: outcome.organizationIds,
		stillSuspendedOrganizationIds: outcome.suspendedOrganizationIds,
		restoredUserIds: outcome.restoredUserIds,
		heldUserIds: outcome.heldUserIds,
		stillDeactivatedUserIds: stillDeactivated,
	};
}

/**
 * Repairs an organization re-enabled before unblock restored members (its
 * last lift was not an unblock made here): its members that its last block
 * deactivated (members by then, still deactivated) and that no other blocked
 * organization holds are reactivated with their reason cleared. Held members
 * refuse it unless `keepHeldMembers` is set.
 */
export async function restoreMembersOfReenabledOrganization(
	organizationId: string,
	actor: BlockActor,
	internalComment: string,
	{ keepHeldMembers = false }: { keepHeldMembers?: boolean } = {},
): Promise<{ restoredUserIds: string[]; heldUserIds: string[] }> {
	const comment = internalComment.trim();
	if (!comment) {
		throw new HTTPException(400, {
			message: "Restoring members needs an internal comment",
		});
	}
	let outcome: { restoredUserIds: string[]; heldUserIds: string[] };
	try {
		outcome = await withEnterpriseSeatsForActivation(
			organizationId,
			async (tx) => {
				await lockOrganizationBlocks(tx);
				const [org] = await tx
					.select({ status: tables.organization.status })
					.from(tables.organization)
					.where(eq(tables.organization.id, organizationId))
					.for("update");
				if (!org) {
					throw new HTTPException(404, {
						message: "Organization not found",
					});
				}
				if ((org.status ?? "active") !== "active") {
					throw new HTTPException(409, {
						message: "Organization is blocked; unblock it instead",
					});
				}
				// Unblocks made here restore their members; this repairs blocks
				// from before block records only.
				const candidates = await membersOfLegacyBlock(tx, organizationId);
				const [legacyBlock] = await tx
					.select({ id: tables.auditLog.id })
					.from(tables.auditLog)
					.where(
						and(
							eq(tables.auditLog.organizationId, organizationId),
							eq(tables.auditLog.action, "organization.block"),
						),
					)
					.limit(1);
				if (!legacyBlock) {
					throw new HTTPException(409, {
						message: "No block of this organization is on record",
					});
				}
				return await restoreMembers(
					tx,
					{ listed: [], assumed: candidates },
					{ organizationIds: [organizationId], blockIds: [] },
					keepHeldMembers,
				);
			},
		);
	} catch (error) {
		if (error instanceof EnterpriseSeatLimitError) {
			throw new HTTPException(409, { message: error.message });
		}
		throw error;
	}

	await logAuditEvent({
		organizationId,
		userId: actor.id,
		action: "organization.update",
		resourceType: "organization",
		resourceId: organizationId,
		metadata: {
			restoredUserCount: outcome.restoredUserIds.length,
			source: "admin",
		},
	});
	await logPlatformAuditEvent({
		userId: actor.id,
		action: "organization.members.restore",
		resourceType: "organization",
		resourceId: organizationId,
		metadata: {
			actorEmail: actor.email,
			organizationId,
			blockIds: [],
			organizationIds: [organizationId],
			restoredUserIds: outcome.restoredUserIds,
			heldUserIds: outcome.heldUserIds,
			comment,
		},
	});
	return outcome;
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
	const { organizationIds, updatedUserIds, previousReason, blockIds } =
		await db.transaction(async (tx) => {
			// Everything is read under the lock; the row lock also serializes with
			// child-safety suspensions.
			await lockOrganizationBlocks(tx);
			const [org] = await tx
				.select({
					id: tables.organization.id,
					status: tables.organization.status,
					blockReason: tables.organization.blockReason,
				})
				.from(tables.organization)
				.where(eq(tables.organization.id, organizationId))
				.for("update");
			assertBlockedOrganization(org);
			await assertNotUnderChildSafetyReview(tx, organizationId);

			const { own, cascaded } = await loadOpenBlocks(tx, organizationId);
			const closing = [...own, ...cascaded];
			const legacyCascadeIds = await findLegacyCascadeOrganizations(
				tx,
				organizationId,
			);
			// A block from before block records deactivated every member.
			const userIds = [
				...new Set([
					...closing.flatMap((block) => block.deactivatedUserIds),
					...(await deactivatedMembers(tx, [
						...(own.length ? [] : [organizationId]),
						...legacyCascadeIds,
					])),
				]),
			];
			const organizationIds = [
				...new Set([
					organizationId,
					...cascaded.map((block) => block.organizationId),
					...legacyCascadeIds,
				]),
			];
			await writeBlockReason(tx, organizationIds, reason);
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
			const result = {
				organizationIds,
				previousReason: org.blockReason,
				blockIds: closing.map((block) => block.id),
			};
			if (userIds.length === 0) {
				return { ...result, updatedUserIds: [] };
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
			return { ...result, updatedUserIds: users.map((user) => user.id) };
		});

	await invalidateOrganizationsCache(organizationIds);

	await logAuditEvent({
		organizationId,
		userId: actor.id,
		action: "organization.update",
		resourceType: "organization",
		resourceId: organizationId,
		metadata: {
			changes: { blockReason: { old: previousReason, new: reason } },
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
			blockIds,
			organizationIds,
			previousReason,
			reason,
		},
	});

	return { organizationIds, userIds: updatedUserIds };
}
