import { and, eq, isNotNull, log, sql } from "@llmgateway/db";

/**
 * `/v1/moderations` writes one log row per request, booked on the last key it
 * tried. The keys that failed before it are in the row's
 * `internalErrorDetails.failedKeyAttempts`, so the per-key rollups add them from
 * there; every other endpoint writes one row per attempt and needs nothing
 * here. Unlike `routingMetadata`, that column survives the retention cleanup, so
 * a rebuild of an old bucket still counts them.
 *
 * Use as `from(log).innerJoin(retriedModerationAttempts, sql`true`)` with
 * `isRetriedModeration` in the filter. The JSON is only opened for moderation
 * rows.
 */
export const isRetriedModeration = and(
	eq(log.apiOrigin, "moderations"),
	isNotNull(log.internalErrorDetails),
);

export const retriedModerationAttempts = sql`lateral (
	select
		attempt ->> 'providerKeyId' as provider_key_id,
		attempt ->> 'finishReason' as finish_reason
	from json_array_elements(
		case
			when ${log.apiOrigin} = 'moderations'
				and json_typeof(${log.internalErrorDetails} -> 'failedKeyAttempts') = 'array'
			then ${log.internalErrorDetails} -> 'failedKeyAttempts'
			else '[]'::json
		end
	) as attempt
) as retried_attempt`;

export const retriedModerationKeyId = sql<string>`retried_attempt.provider_key_id`;

export function getRetriedModerationFields() {
	return {
		requestCount: sql<number>`count(*)::int`.as("requestCount"),
		errorCount: sql<number>`count(*)::int`.as("errorCount"),
		gatewayErrorCount:
			sql<number>`(count(*) filter (where retried_attempt.finish_reason = 'gateway_error'))::int`.as(
				"gatewayErrorCount",
			),
		upstreamErrorCount:
			sql<number>`(count(*) filter (where retried_attempt.finish_reason = 'upstream_error'))::int`.as(
				"upstreamErrorCount",
			),
	};
}
