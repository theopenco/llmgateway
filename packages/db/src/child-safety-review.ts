import {
	and,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	ne,
	notInArray,
	or,
	sql,
} from "drizzle-orm";

import { logger } from "@llmgateway/logger";
import {
	CHILD_SAFETY_REVIEW_BLOCK_REASON,
	isChildSafetyHitPattern,
} from "@llmgateway/shared/child-safety-review";

import { invalidateOrganizationsCache } from "./cache-helpers.js";
import { db } from "./db.js";
import {
	closeOrganizationBlocksBySource,
	recordOrganizationBlock,
} from "./organization-block.js";
import {
	auditLog,
	childSafetyReviewCase,
	childSafetyReviewHit,
	organization,
	organizationBlock,
	platformAuditLog,
	project,
	projectHourlyStats,
	userOrganization,
} from "./schema.js";

import type {
	ChildSafetyReviewAuditMetadata,
	ChildSafetyReviewCaseStatus,
	PlatformAuditLogAction,
} from "./schema.js";
import type { ChildSafetyHitPatternRule } from "@llmgateway/shared/child-safety-review";

const RESOURCE_TYPE = "child_safety_review_case";

/** Hits from a list match: confirmed CSAM first, then unconfirmed. */
export const HASH_MATCH_TRIGGERS = [
	"image_csam_match",
	"video_csam_match",
	"image_unconfirmed_match",
	"video_unconfirmed_match",
] as const;

/**
 * Hits a reviewer sees in the case but that never count toward the
 * auto-suspension pattern: matches the screening service did not confirm.
 */
export const REVIEW_ONLY_TRIGGERS = [
	"image_unconfirmed_match",
	"video_unconfirmed_match",
] as const;

/**
 * The case row's id, always table-qualified: drizzle renders a bare column
 * unqualified in a single-table select, where a hit subquery would read it as
 * the hit's own id.
 */
const caseIdRef = sql`${childSafetyReviewCase}.${sql.identifier("id")}`;

/**
 * Changes only when a hit asks reviewers to be alerted again: a worker
 * acknowledges its email only while this still equals what it read.
 */
export const childSafetyCaseAlertGeneration = sql<number>`(select count(*) from ${childSafetyReviewHit} as h where h.case_id = ${caseIdRef} and h.details @> '{"realert":true}')::int`;

/**
 * When reviewers were alerted before the pending alert: each hit that asks
 * for a new alert records the last one. Null before the first alert.
 */
const childSafetyCasePreviousAlertAt = sql`(select max((h.details->>'previousAlertAt')::timestamptz) from ${childSafetyReviewHit} as h where h.case_id = ${caseIdRef} and h.details @> '{"realert":true}')`;

/** Whether the case alerted reviewers before its pending alert. */
export const childSafetyCaseAlertedBefore = sql<boolean>`(${childSafetyCasePreviousAlertAt} is not null)`;

/**
 * Distinct confirmed list-matched images the case first saw after its
 * previous alert (all of them before the first alert).
 */
export const childSafetyCaseNewConfirmedImages = sql<number>`(select count(*) from (select min(h.created_at) as first_at from ${childSafetyReviewHit} as h cross join lateral jsonb_array_elements_text(case when jsonb_typeof(h.details->'alertKeys') = 'array' then h.details->'alertKeys' else '[]'::jsonb end) as k(key) where h.case_id = ${caseIdRef} and k.key like 'confirmed:%' group by split_part(k.key, ':', 2)) as images where images.first_at > coalesce(${childSafetyCasePreviousAlertAt} at time zone 'UTC', '-infinity'::timestamp))::int`;

/** A confirmed match alerts reviewers again at most this often per case. */
export const CHILD_SAFETY_REALERT_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Identity of one list match for alerting: the image's fingerprint, the list
 * and whether the service confirmed it. Stored on the hit as `alertKeys`.
 */
export function childSafetyMatchAlertKey(match: {
	confirmed: boolean;
	fingerprint: string;
	source: string;
}): string {
	return `${match.confirmed ? "confirmed" : "unconfirmed"}:${match.fingerprint}:${match.source}`;
}

/**
 * Whether a list match on an already open case alerts reviewers again: the
 * first confirmed match on a list (also after unconfirmed ones), the first
 * list match on a case opened by another hit, or a confirmed match once the
 * interval since the last alert has passed. New images on a list already
 * alerted only count toward the next alert, so a stream of known images
 * cannot flood reviewers. Unconfirmed matches never re-alert a case that
 * already holds a list match.
 */
export function shouldRealertChildSafetyCase(options: {
	keys: readonly string[];
	priorKeys: ReadonlySet<string>;
	reviewersAlertedAt: Date | null;
	now: Date;
}): boolean {
	const confirmedLists = (keys: Iterable<string>) =>
		[...keys].flatMap((key) => {
			const match = /^confirmed:[^:]*:(.*)$/.exec(key);
			return match ? [match[1]!] : [];
		});
	const lists = confirmedLists(options.keys);
	const priorLists = new Set(confirmedLists(options.priorKeys));
	if (lists.some((list) => !priorLists.has(list))) {
		return true;
	}
	if (options.priorKeys.size === 0 && options.keys.length > 0) {
		return true;
	}
	return (
		lists.length > 0 &&
		options.reviewersAlertedAt !== null &&
		options.now.getTime() - options.reviewersAlertedAt.getTime() >=
			CHILD_SAFETY_REALERT_INTERVAL_MS
	);
}

// A reviewer's dismissal or restore stands this long: later hits queue,
// never suspend.
const REVIEW_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

// Hourly request stats trail live traffic; an hour counts once it ended this
// long ago.
const STATS_SETTLE_MS = 5 * 60 * 1000;

type Executor = Pick<typeof db, "insert" | "update" | "select">;

export interface ChildSafetyReviewEvidence {
	organizationId: string;
	/** Detector: "content_filter", or e.g. "provider_safety_identifier". */
	source: string;
	/** What fired, e.g. "image_sexual_and_minors" or "minors_and_csam". */
	trigger: string;
	requestId: string;
	projectId?: string | null;
	apiKeyId?: string | null;
	endpoint?: string | null;
	provider?: string | null;
	model?: string | null;
	/** Highest score behind the hit; null for a binary signal. */
	score?: number | null;
	/** Small, content-free JSON: scores, input types. */
	details?: Record<string, unknown>;
}

export interface OpenChildSafetyReviewCaseResult {
	caseId: string;
	/** A new case was opened rather than an open one extended. */
	created: boolean;
	/** This hit suspended the organization. */
	suspended: boolean;
}

export class ChildSafetyReviewCaseError extends Error {
	public constructor(
		public readonly code: "not_found" | "invalid_state",
		message: string,
	) {
		super(message);
	}
}

async function audit(
	executor: Executor,
	action: PlatformAuditLogAction,
	caseId: string,
	metadata: ChildSafetyReviewAuditMetadata,
	userId: string | null = null,
): Promise<void> {
	await executor.insert(platformAuditLog).values({
		userId,
		action,
		resourceType: RESOURCE_TYPE,
		resourceId: caseId,
		metadata,
	});
}

/**
 * Suspend an organization for review. A deleted organization stays deleted;
 * false when nothing changed hands to this block.
 */
async function suspendOrganization(
	executor: Executor,
	organizationId: string,
	block: { internalComment: string; blockedByUserId: string | null },
	from: ("active" | "inactive")[] = ["active"],
): Promise<boolean> {
	const rows = await executor
		.update(organization)
		.set({ status: "inactive", blockReason: CHILD_SAFETY_REVIEW_BLOCK_REASON })
		.where(
			and(
				eq(organization.id, organizationId),
				inArray(organization.status, from),
			),
		)
		.returning({ id: organization.id });
	if (rows.length === 0) {
		return false;
	}
	await recordOrganizationBlock(executor, {
		organizationId,
		category: "child_safety",
		internalComment: block.internalComment,
		source: "child_safety_review",
		customerReason: CHILD_SAFETY_REVIEW_BLOCK_REASON,
		blockedByUserId: block.blockedByUserId,
	});
	return true;
}

/** Whether another case of the organization holds a suspension. */
async function isHeldByAnotherCase(
	executor: Executor,
	organizationId: string,
	caseId: string,
): Promise<boolean> {
	const c = childSafetyReviewCase;
	const rows = await executor
		.select({ id: c.id })
		.from(c)
		.where(
			and(
				eq(c.organizationId, organizationId),
				ne(c.id, caseId),
				or(
					eq(c.status, "suspended"),
					and(eq(c.status, "open"), sql`${c.suspendedAt} is not null`),
				),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** Whether a reviewer cleared the organization (dismiss or restore) lately. */
/**
 * Lock the organization row: serializes an automatic suspension against a
 * reviewer's decision, so each sees the other's committed result.
 */
async function lockOrganization(
	executor: Executor,
	organizationId: string,
): Promise<void> {
	await executor
		.select({ id: organization.id })
		.from(organization)
		.where(eq(organization.id, organizationId))
		.for("update");
}
async function wasRecentlyCleared(
	executor: Executor,
	organizationId: string,
	now: Date,
): Promise<boolean> {
	const c = childSafetyReviewCase;
	const rows = await executor
		.select({ id: c.id })
		.from(c)
		.where(
			and(
				eq(c.organizationId, organizationId),
				inArray(c.status, ["dismissed", "restored"]),
				gt(c.resolvedAt, new Date(now.getTime() - REVIEW_GRACE_MS)),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/**
 * Lift a child-safety suspension; never another kind of block. Its record
 * closes; an admin block placed over it keeps the organization blocked, with
 * that block's reason, until the block is lifted.
 */
async function restoreOrganization(
	executor: Executor,
	organizationId: string,
	unblock: { unblockedByUserId: string; unblockComment: string; now: Date },
): Promise<boolean> {
	await closeOrganizationBlocksBySource(executor, {
		organizationId,
		source: "child_safety_review",
		...unblock,
	});
	const [current] = await executor
		.select({
			status: organization.status,
			blockReason: organization.blockReason,
		})
		.from(organization)
		.where(eq(organization.id, organizationId));
	// Any other state (e.g. deleted by the customer) is not the suspension's.
	if (
		current?.status !== "inactive" ||
		current.blockReason !== CHILD_SAFETY_REVIEW_BLOCK_REASON
	) {
		return false;
	}
	// Another block holds it: an open record, or an admin block from before
	// block records that nothing lifted since.
	const [open] = await executor
		.select({ customerReason: organizationBlock.customerReason })
		.from(organizationBlock)
		.where(
			and(
				eq(organizationBlock.organizationId, organizationId),
				isNull(organizationBlock.unblockedAt),
			),
		)
		.orderBy(desc(organizationBlock.createdAt))
		.limit(1);
	const [lastStatusEntry] = open
		? []
		: await executor
				.select({
					action: auditLog.action,
					blockReason: sql<
						string | null
					>`${auditLog.metadata} ->> 'blockReason'`,
				})
				.from(auditLog)
				.where(
					and(
						eq(auditLog.organizationId, organizationId),
						or(
							inArray(auditLog.action, [
								"organization.block",
								"organization.unblock",
							]),
							and(
								eq(auditLog.action, "organization.update"),
								sql`${auditLog.metadata} ->> 'newStatus' = 'active'`,
							),
						),
					),
				)
				.orderBy(desc(auditLog.createdAt))
				.limit(1);
	const next = open
		? { status: "deleted" as const, blockReason: open.customerReason }
		: lastStatusEntry?.action === "organization.block"
			? { status: "deleted" as const, blockReason: lastStatusEntry.blockReason }
			: { status: "active" as const, blockReason: null };
	await executor
		.update(organization)
		.set(next)
		.where(eq(organization.id, organizationId));
	return true;
}

function startOfHour(date: Date): Date {
	const hour = new Date(date);
	hour.setUTCMinutes(0, 0, 0);
	return hour;
}

/**
 * Requests behind the case's hits that count toward auto-suspension (not
 * `REVIEW_ONLY_TRIGGERS`), optionally only before `before`. Request
 * ids come from the caller, so they only merge records of different detectors
 * (one request reported twice); repeats from one detector stay separate, and
 * a reused id cannot hide repeated hits.
 */
async function countCaseRequests(
	executor: Executor,
	caseId: string,
	before?: Date,
): Promise<number> {
	const h = childSafetyReviewHit;
	const perSource = executor
		.select({
			requestId: h.requestId,
			hits: sql<number>`count(*)`.as("hits"),
		})
		.from(h)
		.where(
			and(
				eq(h.caseId, caseId),
				notInArray(h.trigger, [...REVIEW_ONLY_TRIGGERS]),
				before ? lt(h.createdAt, before) : undefined,
			),
		)
		.groupBy(h.requestId, h.source)
		.as("per_source");
	const perRequest = executor
		.select({ hits: sql<number>`max(${perSource.hits})`.as("hits") })
		.from(perSource)
		.groupBy(perSource.requestId)
		.as("per_request");
	const [row] = await executor
		.select({ n: sql<number>`coalesce(sum(${perRequest.hits}), 0)::int` })
		.from(perRequest);
	return row?.n ?? 0;
}

/** Requests of the organization in hourly buckets in [from, to). */
async function countOrganizationRequests(
	organizationId: string,
	from: Date,
	to: Date,
): Promise<number> {
	const [row] = await db
		.select({
			total: sql<string>`coalesce(sum(${projectHourlyStats.requestCount}), 0)`,
		})
		.from(projectHourlyStats)
		.innerJoin(project, eq(project.id, projectHourlyStats.projectId))
		.where(
			and(
				eq(project.organizationId, organizationId),
				gte(projectHourlyStats.hourTimestamp, from),
				lt(projectHourlyStats.hourTimestamp, to),
			),
		);
	return Number(row?.total ?? 0);
}

/**
 * Whether the open case shows a pattern (see `isChildSafetyHitPattern`).
 * The rate only covers hours the request stats already settled, and an
 * unreadable request count never suspends.
 */
async function isHitPattern(
	executor: Executor,
	organizationId: string,
	openCase: { id: string; firstSeenAt: Date },
	rule: ChildSafetyHitPatternRule,
	now: Date,
): Promise<boolean> {
	const settledUntil = startOfHour(new Date(now.getTime() - STATS_SETTLE_MS));
	const [hitRequests, settledHitRequests] = await Promise.all([
		countCaseRequests(executor, openCase.id),
		countCaseRequests(executor, openCase.id, settledUntil),
	]);
	let settledRequests = 0;
	if (settledHitRequests >= 2) {
		try {
			// Stats are committed data: read outside the transaction, so a
			// failure cannot abort it.
			settledRequests = await countOrganizationRequests(
				organizationId,
				startOfHour(openCase.firstSeenAt),
				settledUntil,
			);
		} catch (error) {
			logger.warn("Child-safety hit rate skipped: request count failed", {
				organizationId,
				error: error instanceof Error ? error : new Error(String(error)),
			});
		}
	}
	return isChildSafetyHitPattern(rule, {
		hitRequests,
		settledHitRequests,
		settledRequests,
	});
}

/**
 * Record a high-confidence child-safety hit: opens the organization's review
 * case, or adds the hit to its open one, and writes a platform audit entry for
 * a new case. With `autoSuspend` the organization is also suspended pending
 * review: `true` at once, or a rule only once the case shows a pattern of
 * hits. The worker alerts reviewers and, after a suspension, the owners.
 * Durable (one transaction) and throws on failure: call it detached from the
 * request and log the error.
 */
export async function openChildSafetyReviewCase(
	evidence: ChildSafetyReviewEvidence,
	options: {
		autoSuspend?: boolean | ChildSafetyHitPatternRule;
		/**
		 * The hit is a list match with these alert keys
		 * (`childSafetyMatchAlertKey`): an open case alerts reviewers again
		 * when `shouldRealertChildSafetyCase` says so.
		 */
		matchAlertKeys?: readonly string[];
		now?: Date;
	} = {},
): Promise<OpenChildSafetyReviewCaseResult> {
	const now = options.now ?? new Date();
	const score = evidence.score ?? null;
	const alertKeys = options.matchAlertKeys ?? [];
	const result = await db.transaction(async (tx) => {
		const c = childSafetyReviewCase;
		let realert = false;
		let previousAlertAt: Date | null = null;
		if (alertKeys.length > 0 || options.autoSuspend) {
			// Organization before case, as in every case writer. It serializes
			// competing matches, also before any case exists to lock, and lets
			// auto-suspension see a dismiss or restore in flight.
			await lockOrganization(tx, evidence.organizationId);
		}
		if (alertKeys.length > 0) {
			const [open] = await tx
				.select({ id: c.id, reviewersAlertedAt: c.reviewersAlertedAt })
				.from(c)
				.where(
					and(
						eq(c.organizationId, evidence.organizationId),
						eq(c.status, "open"),
					),
				)
				.for("update");
			if (open) {
				const h = childSafetyReviewHit;
				const prior = await tx
					.selectDistinct({
						key: sql<string>`jsonb_array_elements_text(${h.details}->'alertKeys')`,
					})
					.from(h)
					.where(
						and(
							eq(h.caseId, open.id),
							sql`jsonb_typeof(${h.details}->'alertKeys') = 'array'`,
						),
					);
				// List matches from before alert keys existed count as unconfirmed.
				const [legacy] = await tx
					.select({ id: h.id })
					.from(h)
					.where(
						and(
							eq(h.caseId, open.id),
							inArray(h.trigger, [...HASH_MATCH_TRIGGERS]),
							sql`${h.details}->'alertKeys' is null`,
						),
					)
					.limit(1);
				realert = shouldRealertChildSafetyCase({
					keys: alertKeys,
					priorKeys: new Set([
						...prior.map((row) => row.key),
						...(legacy ? ["unconfirmed:legacy:legacy"] : []),
					]),
					reviewersAlertedAt: open.reviewersAlertedAt,
					now,
				});
				previousAlertAt = open.reviewersAlertedAt;
			}
		}
		// SET expressions read the row as it was, so the request only replaces
		// the top one when its score beats the old maximum.
		const [row] = await tx
			.insert(c)
			.values({
				organizationId: evidence.organizationId,
				hitCount: 1,
				firstSeenAt: now,
				lastSeenAt: now,
				maxScore: score,
				topRequestId: evidence.requestId,
			})
			.onConflictDoUpdate({
				target: c.organizationId,
				targetWhere: sql`status = 'open'`,
				set: {
					hitCount: sql`${c.hitCount} + 1`,
					lastSeenAt: sql`greatest(${c.lastSeenAt}, excluded.last_seen_at)`,
					maxScore: sql`greatest(${c.maxScore}, excluded.max_score)`,
					topRequestId: sql`case when ${c.maxScore} is null or excluded.max_score > ${c.maxScore} then excluded.top_request_id else ${c.topRequestId} end`,
					...(realert ? { reviewersAlertedAt: null } : {}),
					updatedAt: now,
				},
			})
			.returning({
				id: c.id,
				created: sql<boolean>`xmax = 0`,
				firstSeenAt: c.firstSeenAt,
			});
		if (!row) {
			throw new Error("Child-safety review case upsert returned no row");
		}

		await tx.insert(childSafetyReviewHit).values({
			createdAt: now,
			caseId: row.id,
			organizationId: evidence.organizationId,
			source: evidence.source,
			trigger: evidence.trigger,
			requestId: evidence.requestId,
			projectId: evidence.projectId ?? null,
			apiKeyId: evidence.apiKeyId ?? null,
			endpoint: evidence.endpoint ?? null,
			provider: evidence.provider ?? null,
			model: evidence.model ?? null,
			score,
			details:
				alertKeys.length > 0
					? {
							...evidence.details,
							alertKeys: [...new Set(alertKeys)],
							...(realert ? { realert: true } : {}),
							...(realert && previousAlertAt
								? { previousAlertAt: previousAlertAt.toISOString() }
								: {}),
						}
					: (evidence.details ?? null),
		});

		const metadata: ChildSafetyReviewAuditMetadata = {
			organizationId: evidence.organizationId,
			trigger: evidence.trigger,
			requestId: evidence.requestId,
			score,
		};
		if (row.created) {
			await audit(tx, "child_safety_review.case_opened", row.id, metadata);
		}

		let suspended = false;
		if (
			options.autoSuspend &&
			!(await wasRecentlyCleared(tx, evidence.organizationId, now)) &&
			(options.autoSuspend === true ||
				(await isHitPattern(
					tx,
					evidence.organizationId,
					row,
					options.autoSuspend,
					now,
				)))
		) {
			suspended = await suspendOrganization(tx, evidence.organizationId, {
				internalComment: `Automatic suspension pending child-safety review (case ${row.id}, trigger ${evidence.trigger}).`,
				blockedByUserId: null,
			});
			if (suspended) {
				await tx
					.update(c)
					.set({ autoSuspended: true, suspendedAt: now })
					.where(eq(c.id, row.id));
				await audit(tx, "child_safety_review.auto_suspended", row.id, metadata);
			}
		}
		return { caseId: row.id, created: row.created, suspended };
	});
	if (result.suspended) {
		// The gateway caches organization rows; evict so every key stops now.
		await invalidateOrganizationsCache([evidence.organizationId]);
	}
	return result;
}

export interface ChildSafetyReviewer {
	userId: string;
	email: string;
}

type ReviewDecision = "suspend" | "dismiss" | "restore";

const DECISIONS: Record<
	ReviewDecision,
	{
		from: ChildSafetyReviewCaseStatus;
		to: ChildSafetyReviewCaseStatus;
		action: PlatformAuditLogAction;
	}
> = {
	suspend: {
		from: "open",
		to: "suspended",
		action: "child_safety_review.suspended",
	},
	dismiss: {
		from: "open",
		to: "dismissed",
		action: "child_safety_review.dismissed",
	},
	restore: {
		from: "suspended",
		to: "restored",
		action: "child_safety_review.restored",
	},
};

/**
 * Apply a reviewer's decision: `suspend` confirms an open case and suspends
 * the organization (a deleted one stays deleted); `dismiss` closes an open
 * case and lifts its automatic suspension; `restore` lifts a confirmed
 * suspension. Audited.
 */
export async function decideChildSafetyReviewCase(
	caseId: string,
	decision: ReviewDecision,
	reviewer: ChildSafetyReviewer,
	note: string | null,
	now: Date = new Date(),
): Promise<{ organizationId: string; organizationChanged: boolean }> {
	const rule = DECISIONS[decision];
	const result = await db.transaction(async (tx) => {
		const c = childSafetyReviewCase;
		// Organization before case, as in every case writer.
		const [owner] = await tx
			.select({ organizationId: c.organizationId })
			.from(c)
			.where(eq(c.id, caseId));
		if (owner) {
			await lockOrganization(tx, owner.organizationId);
		}
		const [existing] = await tx
			.select({
				organizationId: c.organizationId,
				status: c.status,
				suspendedAt: c.suspendedAt,
			})
			.from(c)
			.where(eq(c.id, caseId))
			.for("update");
		if (!existing) {
			throw new ChildSafetyReviewCaseError("not_found", "Case not found");
		}
		if (existing.status !== rule.from) {
			throw new ChildSafetyReviewCaseError(
				"invalid_state",
				`Case is ${existing.status}, expected ${rule.from}`,
			);
		}
		// Lift only a suspension this case set, and only when no other case
		// holds one.
		let organizationChanged = false;
		if (decision === "suspend") {
			organizationChanged = await suspendOrganization(
				tx,
				existing.organizationId,
				{
					internalComment: `Suspension confirmed by ${reviewer.email} in child-safety review case ${caseId}.${note ? ` Note: ${note}` : ""}`,
					blockedByUserId: reviewer.userId,
				},
				["active", "inactive"],
			);
		} else if (
			existing.suspendedAt &&
			!(await isHeldByAnotherCase(tx, existing.organizationId, caseId))
		) {
			organizationChanged = await restoreOrganization(
				tx,
				existing.organizationId,
				{
					unblockedByUserId: reviewer.userId,
					unblockComment: `${decision === "dismiss" ? "Dismissed" : "Restored"} by ${reviewer.email} in child-safety review case ${caseId}.${note ? ` Note: ${note}` : ""}`,
					now,
				},
			);
		}
		await tx
			.update(c)
			.set({
				status: rule.to,
				resolvedAt: now,
				resolvedByUserId: reviewer.userId,
				resolutionNote: note,
				...(decision === "suspend" && organizationChanged
					? { suspendedAt: existing.suspendedAt ?? now }
					: {}),
				updatedAt: now,
			})
			.where(eq(c.id, caseId));
		await audit(
			tx,
			rule.action,
			caseId,
			{
				organizationId: existing.organizationId,
				actorEmail: reviewer.email,
				...(note ? { note } : {}),
			},
			reviewer.userId,
		);
		return { organizationId: existing.organizationId, organizationChanged };
	});
	if (result.organizationChanged) {
		await invalidateOrganizationsCache([result.organizationId]);
	}
	return result;
}

/** What an owner or admin of a suspended organization was refused. */
export type ChildSafetyEvasionAttempt =
	| "create_organization"
	| "add_owner_or_admin"
	| "promote_to_owner_or_admin"
	| "accept_owner_or_admin_invite";

/**
 * The organization suspended for child-safety review in which the user is an
 * owner or admin, or null. While one exists the user may not create an
 * organization or become an owner or admin of another; restoring or
 * dismissing the case lifts it.
 */
export async function findChildSafetyRestriction(
	userId: string,
): Promise<string | null> {
	const [row] = await db
		.select({ organizationId: organization.id })
		.from(userOrganization)
		.innerJoin(
			organization,
			eq(organization.id, userOrganization.organizationId),
		)
		.where(
			and(
				eq(userOrganization.userId, userId),
				inArray(userOrganization.role, ["owner", "admin"]),
				or(
					and(
						eq(organization.status, "inactive"),
						eq(organization.blockReason, CHILD_SAFETY_REVIEW_BLOCK_REASON),
					),
					// Also when an older admin block overwrote the suspension state.
					sql`exists (
						select 1 from ${childSafetyReviewCase}
						where ${childSafetyReviewCase.organizationId} = ${organization.id}
							and (
								${childSafetyReviewCase.status} = 'suspended'
								or (
									${childSafetyReviewCase.status} = 'open'
									and ${childSafetyReviewCase.suspendedAt} is not null
								)
							)
					)`,
				),
			),
		)
		.limit(1);
	return row?.organizationId ?? null;
}

/** Audit a refused attempt; `userId` is the restricted user. */
export async function recordChildSafetyEvasionAttempt(options: {
	userId: string;
	suspendedOrganizationId: string;
	attempt: ChildSafetyEvasionAttempt;
	targetOrganizationId?: string;
	/** A third party who acted on the user's behalf, e.g. an inviter. */
	actorEmail?: string;
}): Promise<void> {
	await db.insert(platformAuditLog).values({
		userId: options.userId,
		action: "child_safety_review.evasion_blocked",
		resourceType: "organization",
		resourceId: options.suspendedOrganizationId,
		metadata: {
			organizationId: options.suspendedOrganizationId,
			attempt: options.attempt,
			...(options.targetOrganizationId
				? { targetOrganizationId: options.targetOrganizationId }
				: {}),
			...(options.actorEmail ? { actorEmail: options.actorEmail } : {}),
		},
	});
}
