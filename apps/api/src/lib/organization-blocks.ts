import { HTTPException } from "hono/http-exception";

import {
	EnterpriseSeatLimitError,
	withEnterpriseSeatsForActivation,
} from "@/lib/enterprise-seats.js";

import { logAuditEvent, logPlatformAuditEvent } from "@llmgateway/audit";
import {
	and,
	arrayContains,
	assertOrganizationBlockDetails,
	db,
	eq,
	findBlockHolders,
	findOrganizationsBlockedWithBeforeRecords,
	inArray,
	invalidateOrganizationsCache,
	isHeldByCase,
	isNull,
	isOrganizationBlocked,
	lockOrganizationBlocks,
	ne,
	not,
	notInArray,
	or,
	OrganizationBlockDetailsError,
	resumeChildSafetySuspension,
	sql,
	tables,
} from "@llmgateway/db";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

import type { BlockHolder, OrganizationBlockDetails } from "@llmgateway/db";
import type { AccountBlockReason } from "@llmgateway/shared/account-block";

export interface BlockActor {
	id: string;
	email: string;
}

type Reader = Pick<typeof db, "select">;
type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const CHILD_SAFETY_HOLD_MESSAGE =
	"A child-safety review case holds this organization suspended, so it cannot be re-enabled here. Restore or dismiss the case in the child-safety review queue first.";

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

interface PlannedMember {
	id: string;
	name: string | null;
	email: string;
	blockReason: string | null;
}

/** What lifting the organization's blocks closes, and whom it concerns. */
interface UnblockPlan {
	/** Its open records, and those of organizations blocked with it. */
	closingBlockIds: string[];
	/** Organizations one of whose blocks this closes, itself included. */
	closedOrganizationIds: string[];
	/** Those of them nothing else blocks. */
	liftedOrganizationIds: string[];
	/**
	 * Members a closing record deactivated. Their unchanged reason proves nobody
	 * deactivated them for something else since, so they are restored.
	 */
	recorded: PlannedMember[];
	/**
	 * Other deactivated members. No open record says why: a block from before
	 * records, an earlier re-enable, or staff for another reason. Only an admin
	 * can tell, so they are restored only when picked.
	 */
	unaccounted: PlannedMember[];
	/** Blocked organizations this does not lift, by member they hold. */
	holders: Map<string, BlockHolder[]>;
}

async function planUnblock(
	executor: Reader,
	organizationId: string,
): Promise<UnblockPlan> {
	const b = tables.organizationBlock;
	const u = tables.user;
	const uo = tables.userOrganization;
	const closing = await executor
		.select()
		.from(b)
		.where(
			and(
				isNull(b.unblockedAt),
				or(
					eq(b.organizationId, organizationId),
					inArray(
						b.parentBlockId,
						executor
							.select({ id: b.id })
							.from(b)
							.where(eq(b.organizationId, organizationId)),
					),
				),
			),
		)
		.orderBy(b.createdAt, b.id);
	const closingBlockIds = closing.map((block) => block.id);
	const closedOrganizationIds = [
		...new Set([
			organizationId,
			...closing.map((block) => block.organizationId),
			...(await findOrganizationsBlockedWithBeforeRecords(
				executor,
				organizationId,
			)),
		]),
	];
	const stillBlocked = await executor
		.select({ organizationId: b.organizationId })
		.from(b)
		.where(
			and(
				isNull(b.unblockedAt),
				inArray(b.organizationId, closedOrganizationIds),
				closingBlockIds.length ? notInArray(b.id, closingBlockIds) : undefined,
			),
		);
	const liftedOrganizationIds = closedOrganizationIds.filter(
		(id) => !stillBlocked.some((block) => block.organizationId === id),
	);

	const listedUserIds = [
		...new Set(closing.flatMap((block) => block.deactivatedUserIds)),
	];
	const members: PlannedMember[] = await executor
		.select({
			id: u.id,
			name: u.name,
			email: u.email,
			blockReason: u.blockReason,
		})
		.from(u)
		.where(
			and(
				eq(u.status, "deactivated"),
				or(
					inArray(
						u.id,
						executor
							.select({ userId: uo.userId })
							.from(uo)
							.where(inArray(uo.organizationId, liftedOrganizationIds)),
					),
					listedUserIds.length ? inArray(u.id, listedUserIds) : undefined,
				),
			),
		)
		.orderBy(u.email);
	const isRecorded = (member: PlannedMember) =>
		closing.some(
			(block) =>
				block.deactivatedUserIds.includes(member.id) &&
				block.customerReason === member.blockReason,
		);
	return {
		closingBlockIds,
		closedOrganizationIds,
		liftedOrganizationIds,
		recorded: members.filter(isRecorded),
		unaccounted: members.filter((member) => !isRecorded(member)),
		holders: await findBlockHolders(
			executor,
			members.map((member) => member.id),
			{
				blockIds: closingBlockIds,
				organizationIds: closedOrganizationIds,
			},
		),
	};
}

function isActive(status: string | null | undefined): boolean {
	return (status ?? "active") === "active";
}

export interface UnblockPreviewMember {
	id: string;
	name: string | null;
	email: string;
	blockReason: string | null;
	/** Blocked organizations that keep the member deactivated. */
	heldBy: { id: string; name: string }[];
}

export interface UnblockPreview {
	active: boolean;
	/** Lifted only through the child-safety review queue. */
	heldByChildSafetyReview: boolean;
	organizations: {
		id: string;
		name: string;
		outcome: "active" | "suspended" | "blocked";
	}[];
	recordedMembers: UnblockPreviewMember[];
	unaccountedMembers: UnblockPreviewMember[];
}

/** What `unblockOrganization` would do now. */
export async function previewUnblock(
	organizationId: string,
): Promise<UnblockPreview> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
		columns: { status: true },
	});
	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
	const plan = await planUnblock(db, organizationId);
	const others = await db.query.organization.findMany({
		where: {
			id: {
				in: plan.closedOrganizationIds.filter((id) => id !== organizationId),
			},
		},
		columns: { id: true, name: true },
		orderBy: { id: "asc" },
	});
	const organizations: UnblockPreview["organizations"] = [];
	for (const other of others) {
		organizations.push({
			...other,
			outcome: !plan.liftedOrganizationIds.includes(other.id)
				? "blocked"
				: (await isHeldByCase(db, other.id))
					? "suspended"
					: "active",
		});
	}
	const withHolders = (member: PlannedMember): UnblockPreviewMember => ({
		...member,
		heldBy: (plan.holders.get(member.id) ?? []).map((holder) => ({
			id: holder.organizationId,
			name: holder.organizationName,
		})),
	});
	return {
		active: isActive(org.status),
		heldByChildSafetyReview:
			!isActive(org.status) && (await isHeldByCase(db, organizationId)),
		organizations,
		recordedMembers: plan.recorded.map(withHolders),
		unaccountedMembers: plan.unaccounted.map(withHolders),
	};
}

/**
 * A member who stays deactivated passes to a block that still holds them, so
 * lifting that one restores them, and is shown its reason. A block from before
 * records has no list to pass them to: they are picked when it is lifted. The
 * retention of sign-in records still counts from the block they came from.
 */
async function leaveToHolder(
	tx: DbTransaction,
	userId: string,
	heldBy: BlockHolder[],
): Promise<void> {
	const b = tables.organizationBlock;
	const holder = heldBy.find((h) => h.blockId !== null) ?? heldBy[0];
	if (!holder) {
		return;
	}
	if (holder.blockId) {
		await tx
			.update(b)
			.set({
				deactivatedUserIds: sql`array_append(${b.deactivatedUserIds}, ${userId})`,
			})
			.where(
				and(
					eq(b.id, holder.blockId),
					not(arrayContains(b.deactivatedUserIds, [userId])),
				),
			);
	}
	if (holder.customerReason !== CHILD_SAFETY_REVIEW_BLOCK_REASON) {
		await tx
			.update(tables.user)
			.set({ blockReason: holder.customerReason })
			.where(eq(tables.user.id, userId));
	}
}

function heldMessage(held: BlockHolder[][]): string {
	const names = new Map(
		held.flat().map((h) => [h.organizationId, h.organizationName]),
	);
	const holders = [...names].map(([id, name]) => `"${name}" (${id})`);
	return `${held.length} member(s) would stay deactivated: still held by the block of ${holders.join(", ")}. Unblock that organization first, or confirm to keep them deactivated.`;
}

export interface UnblockOutcome {
	restoredOrganizationIds: string[];
	/** Unblocked with it, but a child-safety review case suspends them. */
	stillSuspendedOrganizationIds: string[];
	restoredUserIds: string[];
	/** Kept deactivated because another blocked organization holds them. */
	heldUserIds: string[];
	/** Members of the organization still deactivated, for any reason. */
	stillDeactivatedUserIds: string[];
}

/**
 * Lifts every block of the organization in one action: re-activates it and
 * the organizations blocked with it, restores the members those blocks
 * deactivated and the ones in `restoreUserIds`, and clears the reason they
 * see. Works on an active organization too, to restore members an earlier
 * re-enable left deactivated.
 *
 * Nobody comes back while another blocked organization holds them: that
 * refuses the whole action, or with `keepHeldMembers` leaves them to that
 * block. A child-safety suspension is lifted only by the review queue.
 * Cancelled subscriptions stay cancelled.
 */
export async function unblockOrganization(
	organizationId: string,
	actor: BlockActor,
	options: {
		internalComment?: string | null;
		/** Deactivated members no open record accounts for. */
		restoreUserIds?: string[];
		keepHeldMembers?: boolean;
	} = {},
): Promise<UnblockOutcome> {
	const org = await db.query.organization.findFirst({
		where: { id: { eq: organizationId } },
		columns: { id: true, name: true },
	});
	if (!org) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
	const comment = options.internalComment?.trim() || null;
	const u = tables.user;

	const mutation = async (tx: DbTransaction) => {
		// Serializes with every block and unblock, so the plan stays true.
		await lockOrganizationBlocks(tx);
		const plan = await planUnblock(tx, organizationId);
		// Review decisions lock their organization before its case: with the rows
		// locked, the cases read below are the committed ones.
		const rows = await tx
			.select({
				id: tables.organization.id,
				status: tables.organization.status,
			})
			.from(tables.organization)
			.where(inArray(tables.organization.id, plan.closedOrganizationIds))
			.orderBy(tables.organization.id)
			.for("update");
		const previousStatus = rows.find(
			(row) => row.id === organizationId,
		)?.status;
		if (isActive(previousStatus)) {
			if (
				plan.closingBlockIds.length === 0 &&
				plan.closedOrganizationIds.length === 1 &&
				!options.restoreUserIds?.length
			) {
				throw new HTTPException(409, {
					message: "Organization is not blocked",
				});
			}
		} else if (await isHeldByCase(tx, organizationId)) {
			throw new HTTPException(409, { message: CHILD_SAFETY_HOLD_MESSAGE });
		}

		const wanted = new Set(options.restoreUserIds ?? []);
		const picked = plan.unaccounted.filter((member) => wanted.has(member.id));
		const known = new Set(
			[...plan.recorded, ...picked].map((member) => member.id),
		);
		const unknown = [...wanted].filter((id) => !known.has(id));
		if (unknown.length > 0) {
			throw new HTTPException(400, {
				message: `Not a deactivated member of the organization: ${unknown.join(", ")}`,
			});
		}
		const held = [...known].flatMap((id) => {
			const heldBy = plan.holders.get(id);
			return heldBy ? [{ id, heldBy }] : [];
		});
		if (held.length > 0 && !options.keepHeldMembers) {
			throw new HTTPException(409, {
				message: heldMessage(held.map((member) => member.heldBy)),
			});
		}
		const restorable = [...known].filter((id) => !plan.holders.has(id));
		const restored = restorable.length
			? await tx
					.update(u)
					.set({ status: "active", blockReason: null })
					.where(and(inArray(u.id, restorable), eq(u.status, "deactivated")))
					.returning({ id: u.id })
			: [];
		for (const member of held) {
			await leaveToHolder(tx, member.id, member.heldBy);
		}

		const restoredOrganizationIds: string[] = [];
		const stillSuspendedOrganizationIds: string[] = [];
		for (const row of rows) {
			if (
				isActive(row.status) ||
				!plan.liftedOrganizationIds.includes(row.id)
			) {
				continue;
			}
			if (await isHeldByCase(tx, row.id)) {
				await resumeChildSafetySuspension(tx, row.id);
				stillSuspendedOrganizationIds.push(row.id);
			} else {
				await tx
					.update(tables.organization)
					.set({ status: "active", blockReason: null })
					.where(eq(tables.organization.id, row.id));
				restoredOrganizationIds.push(row.id);
			}
		}
		if (plan.closingBlockIds.length > 0) {
			await tx
				.update(tables.organizationBlock)
				.set({
					unblockedAt: new Date(),
					unblockedByUserId: actor.id,
					unblockComment: comment,
				})
				.where(inArray(tables.organizationBlock.id, plan.closingBlockIds));
		}
		return {
			previousStatus: previousStatus ?? "active",
			blockIds: plan.closingBlockIds,
			closedOrganizationIds: plan.closedOrganizationIds,
			restoredOrganizationIds,
			stillSuspendedOrganizationIds,
			restoredUserIds: restored.map((row) => row.id),
			pickedUserIds: picked.map((member) => member.id),
			heldUserIds: held.map((member) => member.id),
		};
	};

	let result: Awaited<ReturnType<typeof mutation>>;
	try {
		result = await withEnterpriseSeatsForActivation(organizationId, mutation);
	} catch (error) {
		if (error instanceof EnterpriseSeatLimitError) {
			throw new HTTPException(409, { message: error.message });
		}
		throw error;
	}

	await invalidateOrganizationsCache(result.closedOrganizationIds);

	// The customer log gets the fact, never the comment. One entry per
	// organization whose block this closed, also one something else still
	// blocks: the latest entry tells whether a block from before records holds.
	for (const id of result.closedOrganizationIds) {
		const own = id === organizationId;
		await logAuditEvent({
			organizationId: id,
			userId: actor.id,
			action: "organization.unblock",
			resourceType: "organization",
			resourceId: id,
			metadata: own
				? {
						resourceName: org.name,
						previousStatus: result.previousStatus,
						restoredUserCount: result.restoredUserIds.length,
						source: "admin",
					}
				: { unblockedWithOrganizationId: organizationId, source: "admin" },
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
			blockIds: result.blockIds,
			organizationIds: result.restoredOrganizationIds,
			restoredUserIds: result.restoredUserIds,
			pickedUserIds: result.pickedUserIds,
			heldUserIds: result.heldUserIds,
			...(comment ? { comment } : {}),
		},
	});

	const stillDeactivated = await db
		.select({ id: u.id })
		.from(tables.userOrganization)
		.innerJoin(u, eq(u.id, tables.userOrganization.userId))
		.where(
			and(
				eq(tables.userOrganization.organizationId, organizationId),
				eq(u.status, "deactivated"),
			),
		);
	return {
		restoredOrganizationIds: result.restoredOrganizationIds,
		stillSuspendedOrganizationIds: result.stillSuspendedOrganizationIds,
		restoredUserIds: result.restoredUserIds,
		heldUserIds: result.heldUserIds,
		stillDeactivatedUserIds: stillDeactivated.map((row) => row.id),
	};
}

/** One sentence per fact, so nobody left deactivated goes unnoticed. */
export function describeUnblock(
	organizationId: string,
	outcome: UnblockOutcome,
): string {
	const others = outcome.restoredOrganizationIds.filter(
		(id) => id !== organizationId,
	);
	const stillDeactivated = outcome.stillDeactivatedUserIds.length;
	return [
		outcome.restoredOrganizationIds.includes(organizationId)
			? "Organization unblocked."
			: "",
		`${outcome.restoredUserIds.length} member(s) restored.`,
		others.length > 0
			? `Also unblocked ${others.length} organization(s) blocked with it.`
			: "",
		outcome.stillSuspendedOrganizationIds.length > 0
			? `${outcome.stillSuspendedOrganizationIds.length} organization(s) blocked with it stay suspended for child-safety review.`
			: "",
		stillDeactivated > 0
			? `${stillDeactivated} member(s) are still deactivated and cannot sign in.`
			: "",
	]
		.filter(Boolean)
		.join(" ");
}

/**
 * Changes the reason a blocked organization shows its customer without
 * unblocking it, together with the organizations blocked with it and the
 * members those blocks deactivated. Members no record accounts for keep the
 * reason they have, and so does a listed one whose reason staff changed: that
 * member is no longer the block's to restore.
 */
export async function updateOrganizationBlockReason(
	organizationId: string,
	actor: BlockActor,
	reason: AccountBlockReason,
): Promise<{ organizationIds: string[]; userIds: string[] }> {
	const result = await db.transaction(async (tx) => {
		await lockOrganizationBlocks(tx);
		const plan = await planUnblock(tx, organizationId);
		const rows = await tx
			.select({
				id: tables.organization.id,
				blockReason: tables.organization.blockReason,
			})
			.from(tables.organization)
			.where(inArray(tables.organization.id, plan.closedOrganizationIds))
			.orderBy(tables.organization.id)
			.for("update");
		const own = rows.find((row) => row.id === organizationId);
		if (!own) {
			throw new HTTPException(404, { message: "Organization not found" });
		}
		if (await isHeldByCase(tx, organizationId)) {
			throw new HTTPException(409, { message: CHILD_SAFETY_HOLD_MESSAGE });
		}
		if (!(await isOrganizationBlocked(tx, organizationId))) {
			throw new HTTPException(409, { message: "Organization is not blocked" });
		}
		const b = tables.organizationBlock;
		const userIds = plan.recorded.map((member) => member.id);
		await tx
			.update(tables.organization)
			.set({ blockReason: reason })
			.where(inArray(tables.organization.id, plan.liftedOrganizationIds));
		if (plan.closingBlockIds.length > 0) {
			await tx
				.update(b)
				.set({
					customerReason: reason,
					// Members whose reason staff changed leave the list: if it equals
					// the new one, an unblock would take them for the block's own.
					deactivatedUserIds: userIds.length
						? sql`array(
								select listed.id from unnest(${b.deactivatedUserIds}) as listed(id)
								where ${inArray(sql`listed.id`, userIds)}
							)`
						: [],
				})
				.where(
					and(
						inArray(b.id, plan.closingBlockIds),
						ne(b.source, "admin_disable"),
					),
				);
		}
		if (userIds.length > 0) {
			await tx
				.update(tables.user)
				.set({ blockReason: reason })
				.where(inArray(tables.user.id, userIds));
		}
		return {
			previousReason: own.blockReason,
			blockIds: plan.closingBlockIds,
			organizationIds: plan.liftedOrganizationIds,
			userIds,
		};
	});

	await invalidateOrganizationsCache(result.organizationIds);
	// The new reason only: the old one can be free text from before the fixed
	// reasons.
	await logAuditEvent({
		organizationId,
		userId: actor.id,
		action: "organization.update",
		resourceType: "organization",
		resourceId: organizationId,
		metadata: { blockReason: reason, source: "admin" },
	});
	await logPlatformAuditEvent({
		userId: actor.id,
		action: "organization.block_reason.update",
		resourceType: "organization",
		resourceId: organizationId,
		metadata: {
			actorEmail: actor.email,
			organizationId,
			blockIds: result.blockIds,
			organizationIds: result.organizationIds,
			previousReason: result.previousReason,
			reason,
		},
	});
	return {
		organizationIds: result.organizationIds,
		userIds: result.userIds,
	};
}
