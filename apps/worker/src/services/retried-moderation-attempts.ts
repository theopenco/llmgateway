import { and, eq, isNotNull, log, sql } from "@llmgateway/db";

/**
 * `/v1/moderations` writes one log row per request, booked on the last key it
 * tried. The keys that failed before it are only in `routingMetadata.routing`,
 * so the per-key rollups add them from there; every other endpoint writes one
 * row per attempt and needs nothing here.
 *
 * Use as `from(log).innerJoin(retriedModerationAttempts, sql`true`)
 * .innerJoin(retriedModerationKey, sql`true`)` with `isRetriedModeration` in
 * the filter. The JSON is only opened for moderation rows.
 */
export const isRetriedModeration = and(
	eq(log.apiOrigin, "moderations"),
	isNotNull(log.routingMetadata),
);

/**
 * The attempts the row itself does not stand for. The row is the last attempt,
 * unless the caller hung up during it: a cut-off attempt is not in the list.
 */
export const retriedModerationAttempts = sql`lateral (
	select
		attempt.value ->> 'apiKeyHash' as key_hash,
		(attempt.value ->> 'status_code')::int as status_code
	from json_array_elements(
		case
			when ${log.apiOrigin} = 'moderations'
				and json_typeof(${log.routingMetadata} -> 'routing') = 'array'
			then ${log.routingMetadata} -> 'routing'
			else '[]'::json
		end
	) with ordinality as attempt(value, position)
	where attempt.value ->> 'succeeded' = 'false'
		and (
			${log.canceled} is true
			or attempt.position < json_array_length(${log.routingMetadata} -> 'routing')
		)
) as retried_attempt`;

/**
 * Only platform keys rotate, and the row names them by fingerprint alone. Two
 * stored credentials can hold the same token: count the attempt once, on the
 * active one.
 */
export const retriedModerationKey = sql`lateral (
	select provider_key.id
	from provider_key
	where provider_key.managed
		and provider_key.provider = ${log.usedProvider}
		and provider_key.token_hash = retried_attempt.key_hash
	order by (provider_key.status = 'active') desc nulls last, provider_key.created_at desc, provider_key.id
	limit 1
) as retried_key`;

export const retriedModerationKeyId = sql<string>`retried_key.id`;

// The split of the gateway's `getFinishReasonFromError` for the failures it
// retries on another key: a refused credential is ours, the rest upstream's.
const isGatewayError = sql`retried_attempt.status_code between 400 and 499
	and retried_attempt.status_code not in (404, 408, 409, 424, 429)`;

export function getRetriedModerationFields() {
	return {
		requestCount: sql<number>`count(*)::int`.as("requestCount"),
		errorCount: sql<number>`count(*)::int`.as("errorCount"),
		gatewayErrorCount:
			sql<number>`(count(*) filter (where ${isGatewayError}))::int`.as(
				"gatewayErrorCount",
			),
		upstreamErrorCount:
			sql<number>`(count(*) filter (where not (${isGatewayError})))::int`.as(
				"upstreamErrorCount",
			),
	};
}
