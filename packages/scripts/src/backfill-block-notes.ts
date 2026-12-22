/* eslint-disable no-console */
/**
 * One-off: record the internal category and comment of organizations blocked
 * before block records existed, so the admin notes view, unblock and the
 * mail-triage query know why. Optionally swaps the customer-visible reason for
 * a neutral one (ACCOUNT_BLOCK_REASONS) on the organization and its members.
 *
 * The input is a JSON array kept outside the repository (it holds internal
 * notes):
 *   [{ "organizationId": "...", "category": "content_policy",
 *      "internalComment": "...", "customerReason": "Content that violates our Terms of Use" }]
 *
 * Per entry: create | has-record (an open block record exists) | not-blocked
 * (active, or never blocked per its audit log) | child-safety (left to the
 * review queue) | missing | invalid (bad field or duplicate entry). Its
 * deactivated members are recorded as deactivated by the block (those blocks
 * deactivated every member), so an unblock restores the ones no other block
 * holds. Every pending child-safety suspension without a record also gets one
 * (suspension), its state left to the review queue.
 *
 * Usage:
 *   DATABASE_URL=... pnpm --filter @llmgateway/scripts backfill-block-notes \
 *     --input <file.json> [--apply]
 *
 * Without --apply nothing is written (dry run). With it, everything is written
 * in one transaction.
 */

import { readFileSync } from "node:fs";

import {
	and,
	caseHoldsSuspension,
	childSafetySuspendedOrganizations,
	db,
	eq,
	inArray,
	invalidateOrganizationsCache,
	isNull,
	legacyBlockEvidence,
	lockOrganizationBlocks,
	lockOrganizationRows,
	notExists,
	recordOrganizationBlock,
	tables,
	writeBlockReason,
} from "@llmgateway/db";
import { CHILD_SAFETY_REVIEW_BLOCK_REASON } from "@llmgateway/shared/child-safety-review";

import {
	formatBackfillAction,
	parseBackfillEntries,
	planBlockBackfill,
	planSuspensionRecords,
} from "./backfill-block-notes-lib.js";

import type {
	BackfillAction,
	BackfillOrganizationState,
	PendingSuspension,
} from "./backfill-block-notes-lib.js";

type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0];

function flag(name: string): string | undefined {
	const index = process.argv.indexOf(name);
	if (index === -1) {
		return undefined;
	}
	const value = process.argv[index + 1];
	if (!value || value.startsWith("--")) {
		throw new Error(`${name} needs a value`);
	}
	return value;
}

async function loadState(
	executor: Executor,
	organizationIds: string[],
): Promise<Map<string, BackfillOrganizationState>> {
	const orgs = await executor
		.select({
			id: tables.organization.id,
			status: tables.organization.status,
			blockReason: tables.organization.blockReason,
			blocked: legacyBlockEvidence,
		})
		.from(tables.organization)
		.where(inArray(tables.organization.id, organizationIds));
	const suspended = await childSafetySuspendedOrganizations(
		executor,
		organizationIds,
	);
	const open = await executor
		.select({ organizationId: tables.organizationBlock.organizationId })
		.from(tables.organizationBlock)
		.where(
			and(
				inArray(tables.organizationBlock.organizationId, organizationIds),
				isNull(tables.organizationBlock.unblockedAt),
			),
		);
	const members = await executor
		.select({
			organizationId: tables.userOrganization.organizationId,
			userId: tables.user.id,
			status: tables.user.status,
		})
		.from(tables.userOrganization)
		.innerJoin(tables.user, eq(tables.user.id, tables.userOrganization.userId))
		.where(inArray(tables.userOrganization.organizationId, organizationIds));
	const withOpenBlock = new Set(open.map((row) => row.organizationId));
	return new Map(
		orgs.map((org) => [
			org.id,
			{
				id: org.id,
				status: org.status,
				blockReason: org.blockReason,
				blocked: Boolean(org.blocked),
				childSafetySuspended: suspended.has(org.id),
				hasOpenBlock: withOpenBlock.has(org.id),
				// Blocks before block records deactivated every member.
				blockedMemberIds: members
					.filter(
						(m) => m.organizationId === org.id && m.status === "deactivated",
					)
					.map((m) => m.userId),
			},
		]),
	);
}

/** Pending child-safety suspensions (by review case) without a record. */
async function loadPendingSuspensions(
	executor: Executor,
): Promise<PendingSuspension[]> {
	const c = tables.childSafetyReviewCase;
	const b = tables.organizationBlock;
	const rows = await executor
		.select({ organizationId: c.organizationId, caseId: c.id })
		.from(c)
		.where(
			and(
				caseHoldsSuspension,
				notExists(
					executor
						.select({ id: b.id })
						.from(b)
						.where(
							and(
								eq(b.organizationId, c.organizationId),
								eq(b.source, "child_safety_review"),
								isNull(b.unblockedAt),
							),
						),
				),
			),
		)
		.orderBy(c.organizationId, c.id);
	// One record per organization, naming its first pending case.
	const seen = new Set<string>();
	return rows.filter((row) => {
		if (seen.has(row.organizationId)) {
			return false;
		}
		seen.add(row.organizationId);
		return true;
	});
}

async function main() {
	const input = flag("--input");
	if (!input) {
		throw new Error("--input is required");
	}
	const apply = process.argv.includes("--apply");
	const entries = parseBackfillEntries(readFileSync(input, "utf8"));
	const organizationIds = [...new Set(entries.map((e) => e.organizationId))];

	const plan = async (executor: Executor) => [
		...planBlockBackfill(entries, await loadState(executor, organizationIds)),
		...planSuspensionRecords(await loadPendingSuspensions(executor)),
	];
	const report = (actions: BackfillAction[]) => {
		for (const action of actions) {
			console.log(formatBackfillAction(action));
		}
		const kinds = [
			"create",
			"suspension",
			"has-record",
			"not-blocked",
			"child-safety",
			"missing",
			"invalid",
		];
		console.log(
			`\nSummary: ${kinds.map((kind) => `${kind} ${actions.filter((a) => a.kind === kind).length}`).join(", ")}`,
		);
	};

	if (!apply) {
		// Read-only: the plan is computed in a transaction that writes nothing.
		await db.transaction(async (tx) => report(await plan(tx)), {
			accessMode: "read only",
		});
		console.log("Dry run: pass --apply to write.");
		return;
	}

	await db.transaction(async (tx) => {
		// The lock every block and unblock takes, so none runs between this
		// plan and its writes.
		await lockOrganizationBlocks(tx);
		// Row locks too, before the cases are read: a review decision takes
		// its organization's row first. Also the organizations of pending
		// suspensions, which get a record.
		const pending = await loadPendingSuspensions(tx);
		await lockOrganizationRows(tx, [
			...new Set([
				...organizationIds,
				...pending.map((row) => row.organizationId),
			]),
		]);
		const actions = await plan(tx);
		report(actions);
		// A member shared by two entries must end with one reason.
		const memberReasons = new Map<string, string | null>();
		for (const action of actions) {
			if (action.kind !== "create") {
				continue;
			}
			const reason = action.newReason ?? action.previousReason;
			for (const userId of action.deactivatedUserIds) {
				if (memberReasons.has(userId) && memberReasons.get(userId) !== reason) {
					throw new Error(
						`Member ${userId} would get different reasons from two entries; give them the same customerReason.`,
					);
				}
				memberReasons.set(userId, reason);
			}
		}
		for (const action of actions) {
			if (action.kind === "suspension") {
				// Its state stays the review queue's.
				await recordOrganizationBlock(tx, {
					organizationId: action.organizationId,
					category: "child_safety",
					internalComment: action.internalComment,
					source: "child_safety_review",
					customerReason: CHILD_SAFETY_REVIEW_BLOCK_REASON,
				});
				continue;
			}
			if (action.kind !== "create") {
				continue;
			}
			await recordOrganizationBlock(tx, {
				organizationId: action.organizationId,
				category: action.category,
				internalComment: action.internalComment,
				source: "backfill",
				customerReason: action.newReason ?? action.previousReason,
				deactivatedUserIds: action.deactivatedUserIds,
			});
			if (action.newReason) {
				await writeBlockReason(tx, [action.organizationId], action.newReason);
				if (action.deactivatedUserIds.length > 0) {
					await tx
						.update(tables.user)
						.set({ blockReason: action.newReason })
						.where(inArray(tables.user.id, action.deactivatedUserIds));
				}
			}
		}
	});
	await invalidateOrganizationsCache(organizationIds);
	console.log("Applied.");
}

void main()
	.then(() => process.exit(0))
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
