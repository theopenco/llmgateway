import {
	and,
	db,
	eq,
	gt,
	gte,
	or,
	organizationHasNoOpenBlock,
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
/** Failures in a row that end a pass: the bucket is down, tomorrow retries. */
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
	const mayPurge = () =>
		and(
			organizationNotOnLegalHold(project.organizationId),
			organizationHasNoOpenBlock(project.organizationId),
		);
	let purged = 0;
	let failures = 0;
	let after = "";
	while (!isStopRequested()) {
		const rows = await db
			.select({ id: project.id })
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
					mayPurge(),
				),
			)
			.orderBy(project.id)
			.limit(PAGE_SIZE);
		for (const { id } of rows) {
			if (isStopRequested()) {
				return purged;
			}
			// Asked again before every batch, so a hold or block placed meanwhile
			// stops it.
			const shouldContinue = async () => {
				if (isStopRequested()) {
					return false;
				}
				const allowed = await db
					.select({ id: project.id })
					.from(project)
					.where(and(eq(project.id, id), mayPurge()));
				return allowed.length > 0;
			};
			try {
				let done = true;
				for (const bucket of buckets) {
					done &&= await deleteGcsPrefix(bucket, responsesArchivePrefix(id), {
						timeoutMs: REQUEST_TIMEOUT_MS,
						shouldContinue,
					});
				}
				failures = 0;
				if (done) {
					purged++;
				}
			} catch (error) {
				logger.error("Failed to purge a deleted project's stored responses", {
					projectId: id,
					error,
				});
				if (++failures >= MAX_FAILURES) {
					return purged;
				}
			}
		}
		if (rows.length < PAGE_SIZE) {
			break;
		}
		after = rows.at(-1)!.id;
	}
	return purged;
}
