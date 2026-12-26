import { and, db, eq, gt, gte, isNull, lte, or, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { responsesArchivePrefix } from "@llmgateway/shared";
import { isOnLegalHold } from "@llmgateway/shared/flagged-payload";
import { deleteGcsPrefix } from "@llmgateway/shared/gcs";

/** 32 days: by then the bucket's 30-day lifecycle rule has deleted everything. */
const LOOKBACK_MS = 32 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 500;
const REQUEST_TIMEOUT_MS = 30_000;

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
 * so a response stored during the deletion goes too. Organizations on legal
 * hold are left to the bucket's lifecycle rule. Returns the purged projects.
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
	let purged = 0;
	let after = "";
	while (!isStopRequested()) {
		const rows = await db
			.select({ id: project.id, organizationId: organization.id })
			.from(project)
			.innerJoin(organization, eq(project.organizationId, organization.id))
			.where(
				and(
					gt(project.id, after),
					or(
						and(eq(project.status, "deleted"), gte(project.updatedAt, since)),
						and(
							eq(organization.status, "deleted"),
							gte(organization.updatedAt, since),
						),
					),
					or(
						isNull(organization.legalHoldUntil),
						lte(organization.legalHoldUntil, now),
					),
				),
			)
			.orderBy(project.id)
			.limit(PAGE_SIZE);
		for (const { id, organizationId } of rows) {
			if (isStopRequested()) {
				return purged;
			}
			// Asked again before every batch, so a hold placed meanwhile stops it.
			const shouldContinue = async () => {
				if (isStopRequested()) {
					return false;
				}
				const [row] = await db
					.select({ legalHoldUntil: organization.legalHoldUntil })
					.from(organization)
					.where(eq(organization.id, organizationId));
				return !isOnLegalHold(row?.legalHoldUntil);
			};
			try {
				let done = true;
				for (const bucket of buckets) {
					done &&= await deleteGcsPrefix(bucket, responsesArchivePrefix(id), {
						timeoutMs: REQUEST_TIMEOUT_MS,
						shouldContinue,
					});
				}
				if (done) {
					purged++;
				}
			} catch (error) {
				logger.error("Failed to purge a deleted project's stored responses", {
					projectId: id,
					error,
				});
			}
		}
		if (rows.length < PAGE_SIZE) {
			break;
		}
		after = rows.at(-1)!.id;
	}
	return purged;
}
