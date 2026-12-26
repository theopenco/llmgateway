import {
	and,
	db,
	eq,
	gt,
	gte,
	isOrganizationBlocked,
	or,
	organizationNotOnLegalHold,
	tables,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { responsesArchivePrefix } from "@llmgateway/shared";
import { deleteGcsPrefix } from "@llmgateway/shared/gcs";

/** 32 days: by then the bucket's 30-day lifecycle rule has deleted everything. */
const LOOKBACK_MS = 32 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 500;
const REQUEST_TIMEOUT_MS = 30_000;
/** Failures in a row that skip a bucket for the pass; the next one retries. */
const MAX_FAILURES = 3;

/**
 * RESPONSES_STORAGE_PURGE_BUCKETS names every bucket when gateways in several
 * regions have their own; otherwise the gateway's bucket is the only one.
 */
function purgeBuckets(): string[] {
	const value =
		process.env.RESPONSES_STORAGE_PURGE_BUCKETS ??
		process.env.RESPONSES_STORAGE_GCS_BUCKET ??
		"";
	return value
		.split(",")
		.map((bucket) => bucket.trim())
		.filter(Boolean);
}

/**
 * Delete the archived responses of projects that were deleted, themselves or
 * with their organization. Repeated on every pass while anything could be left,
 * so a response stored during the deletion goes too. Organizations that are on
 * legal hold or blocked (which can be undone) are left to the bucket's
 * lifecycle rule. Returns the purged projects.
 */
export async function purgeDeletedProjectResponses(
	now = new Date(),
	isStopRequested: () => boolean = () => false,
): Promise<number> {
	const buckets = purgeBuckets();
	if (buckets.length === 0) {
		return 0;
	}
	const since = new Date(now.getTime() - LOOKBACK_MS);
	const { organization, project } = tables;
	const deletedAndNotHeld = () =>
		and(
			or(
				and(eq(project.status, "deleted"), gte(project.updatedAt, since)),
				and(
					eq(organization.status, "deleted"),
					gte(organization.updatedAt, since),
				),
			),
			organizationNotOnLegalHold(project.organizationId),
		);
	const failures = new Map<string, number>();
	const isDown = (bucket: string) =>
		(failures.get(bucket) ?? 0) >= MAX_FAILURES;
	let purged = 0;
	let after = "";
	while (!isStopRequested()) {
		const rows = await db
			.select({ id: project.id, organizationId: project.organizationId })
			.from(project)
			.innerJoin(organization, eq(project.organizationId, organization.id))
			.where(and(gt(project.id, after), deletedAndNotHeld()))
			.orderBy(project.id)
			.limit(PAGE_SIZE);
		for (const { id, organizationId } of rows) {
			// Asked again before every batch: a hold, a block or a restored
			// organization stops the deletion.
			const mayPurge = async () => {
				if (isStopRequested()) {
					return false;
				}
				const current = await db
					.select({ id: project.id })
					.from(project)
					.innerJoin(organization, eq(project.organizationId, organization.id))
					.where(and(eq(project.id, id), deletedAndNotHeld()));
				return (
					current.length > 0 &&
					!(await isOrganizationBlocked(db, organizationId))
				);
			};
			if (isStopRequested() || buckets.every(isDown)) {
				return purged;
			}
			if (!(await mayPurge())) {
				continue;
			}
			let done = true;
			for (const bucket of buckets) {
				if (isDown(bucket)) {
					done = false;
					continue;
				}
				try {
					const finished = await deleteGcsPrefix(
						bucket,
						responsesArchivePrefix(id),
						{ timeoutMs: REQUEST_TIMEOUT_MS, shouldContinue: mayPurge },
					);
					failures.set(bucket, 0);
					if (!finished) {
						done = false;
						break;
					}
				} catch (error) {
					done = false;
					failures.set(bucket, (failures.get(bucket) ?? 0) + 1);
					logger.error("Failed to purge a deleted project's stored responses", {
						projectId: id,
						bucket,
						error,
					});
				}
			}
			if (done) {
				purged++;
			}
		}
		if (rows.length < PAGE_SIZE) {
			break;
		}
		after = rows.at(-1)!.id;
	}
	return purged;
}
