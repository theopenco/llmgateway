/**
 * Plan for recording the internal note of organizations blocked before block
 * records existed. Pure: the script loads the state and applies the plan.
 */

import {
	ORGANIZATION_BLOCK_CATEGORIES,
	ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH,
} from "@llmgateway/db";
import { ACCOUNT_BLOCK_REASONS } from "@llmgateway/shared/account-block";

import type { OrganizationBlockCategory } from "@llmgateway/db";
import type { AccountBlockReason } from "@llmgateway/shared/account-block";

export interface BackfillEntry {
	organizationId: string;
	category: string;
	internalComment: string;
	/** Optional neutral reason to show instead of the stored one. */
	customerReason?: string;
}

export interface BackfillOrganizationState {
	id: string;
	status: string | null;
	blockReason: string | null;
	/** Its audit log shows a block nothing lifted (legacyBlockEvidence). */
	blocked: boolean;
	/** Under a child-safety suspension (childSafetySuspendedOrganizations). */
	childSafetySuspended: boolean;
	hasOpenBlock: boolean;
	/** Its deactivated members; blocks before records deactivated every one. */
	blockedMemberIds: string[];
}

/** A pending child-safety suspension without a block record. */
export interface PendingSuspension {
	organizationId: string;
	caseId: string;
}

export type BackfillAction =
	| {
			kind: "create";
			organizationId: string;
			category: OrganizationBlockCategory;
			internalComment: string;
			deactivatedUserIds: string[];
			previousReason: string | null;
			newReason: AccountBlockReason | null;
	  }
	| {
			/** A record for a pending child-safety suspension; state untouched. */
			kind: "suspension";
			organizationId: string;
			caseId: string;
			internalComment: string;
	  }
	| {
			kind:
				| "missing"
				| "not-blocked"
				| "has-record"
				| "child-safety"
				| "invalid";
			organizationId: string;
			detail?: string;
	  };

export function parseBackfillEntries(json: string): BackfillEntry[] {
	const parsed: unknown = JSON.parse(json);
	if (!Array.isArray(parsed)) {
		throw new Error("Expected a JSON array of entries");
	}
	return parsed.map((raw, index) => {
		const entry = raw as Partial<BackfillEntry>;
		if (typeof entry.organizationId !== "string") {
			throw new Error(`Entry ${index}: organizationId is required`);
		}
		return {
			organizationId: entry.organizationId,
			category: String(entry.category ?? ""),
			internalComment: String(entry.internalComment ?? ""),
			...(entry.customerReason !== undefined
				? { customerReason: String(entry.customerReason) }
				: {}),
		};
	});
}

function isCategory(value: string): value is OrganizationBlockCategory {
	return (ORGANIZATION_BLOCK_CATEGORIES as readonly string[]).includes(value);
}

function isReason(value: string): value is AccountBlockReason {
	return (ACCOUNT_BLOCK_REASONS as readonly string[]).includes(value);
}

export function planBlockBackfill(
	entries: BackfillEntry[],
	organizations: Map<string, BackfillOrganizationState>,
): BackfillAction[] {
	const seen = new Set<string>();
	return entries.map((entry): BackfillAction => {
		const { organizationId } = entry;
		const comment = entry.internalComment.trim();
		// One record per organization: a second entry is never applied.
		if (seen.has(organizationId)) {
			return { kind: "invalid", organizationId, detail: "duplicate" };
		}
		seen.add(organizationId);
		if (!isCategory(entry.category)) {
			return { kind: "invalid", organizationId, detail: "category" };
		}
		if (!comment || comment.length > ORGANIZATION_BLOCK_COMMENT_MAX_LENGTH) {
			return { kind: "invalid", organizationId, detail: "internalComment" };
		}
		if (entry.customerReason !== undefined && !isReason(entry.customerReason)) {
			return { kind: "invalid", organizationId, detail: "customerReason" };
		}
		const org = organizations.get(organizationId);
		if (!org) {
			return { kind: "missing", organizationId };
		}
		// Recorded by planSuspensionRecords; lifted only through the review queue.
		if (org.childSafetySuspended) {
			return { kind: "child-safety", organizationId };
		}
		// Never blocked, e.g. deleted by the customer: nothing to record.
		if ((org.status ?? "active") === "active" || !org.blocked) {
			return { kind: "not-blocked", organizationId };
		}
		if (org.hasOpenBlock) {
			return { kind: "has-record", organizationId };
		}
		const newReason =
			entry.customerReason !== undefined &&
			entry.customerReason !== org.blockReason
				? entry.customerReason
				: null;
		return {
			kind: "create",
			organizationId,
			category: entry.category,
			internalComment: comment,
			deactivatedUserIds: org.blockedMemberIds,
			previousReason: org.blockReason,
			newReason,
		};
	});
}

/**
 * A record for every pending child-safety suspension that has none, so each
 * suspension is held by its record as well as by its review case.
 */
export function planSuspensionRecords(
	pending: PendingSuspension[],
): BackfillAction[] {
	return pending.map((suspension) => ({
		kind: "suspension",
		organizationId: suspension.organizationId,
		caseId: suspension.caseId,
		internalComment: `Suspension pending in child-safety review case ${suspension.caseId}, recorded by the block notes backfill.`,
	}));
}

/**
 * One line per entry. Never prints the internal comment, only its length, so
 * the output can be pasted into a PR or a channel.
 */
export function formatBackfillAction(action: BackfillAction): string {
	const head = `${action.kind.padEnd(12)} org ${action.organizationId}`;
	if (action.kind === "suspension") {
		return `${head} case ${action.caseId}`;
	}
	if (action.kind !== "create") {
		return action.detail ? `${head} (${action.detail})` : head;
	}
	const reason = action.newReason
		? ` reason ${JSON.stringify(action.previousReason)} -> ${JSON.stringify(action.newReason)}`
		: "";
	return `${head} category=${action.category} comment=${action.internalComment.length} chars members=${action.deactivatedUserIds.length}${reason}`;
}
