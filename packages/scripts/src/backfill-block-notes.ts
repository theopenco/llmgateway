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
 * Per entry: create | has-record (an open block record exists) | not-blocked |
 * child-safety (left to the review queue) | missing | invalid (bad field or
 * duplicate entry). Members deactivated with the organization's reason are
 * recorded as deactivated by the block, so an unblock restores them.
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
	db,
	eq,
	inArray,
	invalidateOrganizationsCache,
	isNull,
	legacyHeldMembers,
	lockOrganizationBlocks,
	recordOrganizationBlock,
	tables,
} from "@llmgateway/db";

import {
	formatBackfillAction,
	parseBackfillEntries,
	planBlockBackfill,
} from "./backfill-block-notes-lib.js";

import type { BackfillOrganizationState } from "./backfill-block-notes-lib.js";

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
		})
		.from(tables.organization)
		.where(inArray(tables.organization.id, organizationIds));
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
			blockReason: tables.user.blockReason,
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
				hasOpenBlock: withOpenBlock.has(org.id),
				blockedMemberIds: members
					.filter(
						(m) =>
							m.organizationId === org.id &&
							m.status === "deactivated" &&
							org.blockReason !== null &&
							m.blockReason === org.blockReason,
					)
					.map((m) => m.userId),
			},
		]),
	);
}

async function main() {
	const input = flag("--input");
	if (!input) {
		throw new Error("--input is required");
	}
	const apply = process.argv.includes("--apply");
	const entries = parseBackfillEntries(readFileSync(input, "utf8"));
	const organizationIds = [...new Set(entries.map((e) => e.organizationId))];

	const report = (actions: ReturnType<typeof planBlockBackfill>) => {
		for (const action of actions) {
			console.log(formatBackfillAction(action));
		}
		const kinds = [
			"create",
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
		await db.transaction(
			async (tx) =>
				report(
					planBlockBackfill(entries, await loadState(tx, organizationIds)),
				),
			{ accessMode: "read only" },
		);
		console.log("Dry run: pass --apply to write.");
		return;
	}

	await db.transaction(async (tx) => {
		// The lock every block and unblock takes, so none runs between this
		// plan and its writes.
		await lockOrganizationBlocks(tx);
		// Row locks too: child-safety suspensions take only these.
		await tx
			.select({ id: tables.organization.id })
			.from(tables.organization)
			.where(inArray(tables.organization.id, organizationIds))
			.orderBy(tables.organization.id)
			.for("update");
		const actions = planBlockBackfill(
			entries,
			await loadState(tx, organizationIds),
		);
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
			// A new reason would stop another legacy-blocked organization of
			// theirs from matching them, and an unblock would release them.
			if (action.newReason && action.deactivatedUserIds.length > 0) {
				const held = await legacyHeldMembers(
					tx,
					action.deactivatedUserIds,
					[action.organizationId],
				);
				if (held.size > 0) {
					throw new Error(
						`Organization ${action.organizationId}: members ${[...held].join(", ")} are also held by another blocked organization; leave customerReason out for this entry.`,
					);
				}
			}
		}
		for (const action of actions) {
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
				await tx
					.update(tables.organization)
					.set({ blockReason: action.newReason })
					.where(eq(tables.organization.id, action.organizationId));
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
