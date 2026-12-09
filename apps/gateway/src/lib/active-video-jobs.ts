import { and, db, eq, gt, inArray, isNull, sql, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";

// Matches the worker's job lifetime, so a stuck row cannot hold a slot forever.
const ACTIVE_VIDEO_JOB_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * Video jobs of an organization still running upstream. A submission returns
 * as soon as the job is queued, so these count against the video concurrency
 * budget on top of in-flight submissions. Served by `video_job_org_pending_idx`.
 * Fails open like the Redis limiters: on a query error the in-flight
 * submissions alone gate the request.
 */
export async function countActiveVideoJobs(
	organizationId: string,
): Promise<number> {
	try {
		return await queryActiveVideoJobs(organizationId);
	} catch (error) {
		logger.error("Error counting active video jobs:", error as Error);
		return 0;
	}
}

async function queryActiveVideoJobs(organizationId: string): Promise<number> {
	const [row] = await db
		.select({ count: sql<number>`count(*)::int` })
		.from(tables.videoJob)
		.where(
			and(
				eq(tables.videoJob.organizationId, organizationId),
				isNull(tables.videoJob.logId),
				inArray(tables.videoJob.status, ["queued", "in_progress"]),
				gt(
					tables.videoJob.createdAt,
					new Date(Date.now() - ACTIVE_VIDEO_JOB_WINDOW_MS),
				),
			),
		);
	return Number(row?.count ?? 0) || 0;
}
