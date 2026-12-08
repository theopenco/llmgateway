import {
	aggregationProgress,
	and,
	contentFilterVerdict,
	db,
	eq,
	inArray,
	isNotNull,
	log,
	lt,
	sql,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getLogRetentionCutoff } from "@llmgateway/shared/log-retention";

import { formatUTCTimestamp } from "./project-stats-aggregator.js";

const ONE_HOUR_MS = 60 * 60 * 1000;
// Rows are inserted from a queue after the request, so an in-progress hour is
// copied only up to this long ago; the settled recopy picks up the rest.
const COPY_LAG_MS = 2 * 60 * 1000;
// aggregation_progress row per hour: refreshedAt is how far `log` has been
// copied (exclusive), finalizedAt that the settled recopy ran.
const VERDICT_PROGRESS_JOB = "content-filter-verdicts";

function hourStart(targetHour: Date) {
	const start = new Date(targetHour);
	start.setUTCMinutes(0, 0, 0);
	return start;
}

/**
 * Copy the content filter verdicts logged in `targetHour` into
 * contentFilterVerdict, reading only `log` rows past the hour's copy watermark.
 * `final` recopies the whole hour once, for rows inserted after their window
 * was copied. Idempotent: a verdict already copied only advances createdAt.
 */
export async function syncContentFilterVerdicts(
	targetHour: Date,
	{ final = false }: { final?: boolean } = {},
) {
	const start = hourStart(targetHour);
	const end = new Date(start.getTime() + ONE_HOUR_MS);
	if (start < getLogRetentionCutoff()) {
		return { copied: 0 };
	}
	const [progress] = await db
		.select()
		.from(aggregationProgress)
		.where(
			and(
				eq(aggregationProgress.job, VERDICT_PROGRESS_JOB),
				eq(aggregationProgress.bucketTimestamp, start),
			),
		);
	if (progress?.finalizedAt) {
		return { copied: 0 };
	}
	const now = Date.now();
	const from = final ? start : (progress?.refreshedAt ?? start);
	const to = final ? end : new Date(Math.min(end.getTime(), now - COPY_LAG_MS));
	if (from >= to && !final) {
		return { copied: 0 };
	}

	const hour = formatUTCTimestamp(start);
	const copied = await db.transaction(async (tx) => {
		const result = await tx.execute<{ copied: number }>(sql`
			with inserted as (
			insert into ${contentFilterVerdict} (
				hour_timestamp, organization_id, project_id, request_id, classifier,
				role, used_model, used_provider, api_key_id, created_at,
				first_for_request, internal_scope, level, violation, blocked,
				moderation_failed, duration_ms, classifier_duration_ms,
				classifier_requests, image_duration_ms, matched_categories,
				category_scores, moderation_errors
			)
			with evaluations as (
				select
					${log.requestId} as request_id,
					${log.organizationId} as organization_id,
					${log.projectId} as project_id,
					${log.apiKeyId} as api_key_id,
					${log.usedModel} as used_model,
					${log.usedProvider} as used_provider,
					${log.createdAt} as created_at,
					evaluation.*
				from ${log}
				cross join lateral jsonb_to_record(${log.gatewayContentFilterEvaluation}) as evaluation(
					classifier text,
					violation boolean,
					action text,
					level text,
					"categoryScores" jsonb,
					"matchedCategories" jsonb,
					"moderationFailed" boolean,
					"durationMs" double precision,
					"internalScope" text,
					"classifierDurationMs" double precision,
					"classifierRequests" integer,
					"imageDurationMs" double precision,
					"moderationErrors" jsonb,
					shadows jsonb
				)
				where ${log.createdAt} >= ${formatUTCTimestamp(from)}::timestamp
					and ${log.createdAt} < ${formatUTCTimestamp(to)}::timestamp
					and ${log.gatewayContentFilterEvaluation} is not null
			),
			verdicts as (
				select
					request_id, organization_id, project_id, api_key_id, used_model,
					used_provider, created_at, coalesce(level, '') as level, verdict.*
				from evaluations
				-- The deciding verdict, then each shadow classifier's.
				cross join lateral (
					select
						coalesce(classifier, 'openai') as classifier,
						'deciding' as role,
						coalesce(violation, false) as violation,
						coalesce(action = 'blocked', false) as blocked,
						"matchedCategories" as matched_categories,
						"categoryScores" as category_scores,
						coalesce("moderationFailed", false) as moderation_failed,
						round("durationMs")::bigint as duration_ms,
						"internalScope" as scope,
						"classifierDurationMs" as classifier_duration_ms,
						"classifierRequests" as classifier_requests,
						"imageDurationMs" as image_duration_ms,
						"moderationErrors" as moderation_errors
					union all
					select
						shadow ->> 'classifier',
						'shadow',
						coalesce((shadow ->> 'violation')::boolean, false),
						false,
						shadow -> 'matchedCategories',
						shadow -> 'categoryScores',
						coalesce((shadow ->> 'moderationFailed')::boolean, false),
						round((shadow ->> 'durationMs')::double precision)::bigint,
						shadow ->> 'internalScope',
						(shadow ->> 'classifierDurationMs')::double precision,
						(shadow ->> 'classifierRequests')::integer,
						(shadow ->> 'imageDurationMs')::double precision,
						shadow -> 'moderationErrors'
					from jsonb_array_elements(
						case when jsonb_typeof(shadows) = 'array' then shadows else '[]'::jsonb end
					) as shadow
					where shadow ->> 'classifier' is not null
				) as verdict
			),
			-- Retries copy the evaluation onto every attempt: keep the latest
			-- attempt per model.
			latest as (
				select distinct on (
					organization_id, project_id, request_id, classifier, role,
					used_model, used_provider
				) *
				from verdicts
				order by organization_id, project_id, request_id, classifier, role,
					used_model, used_provider, created_at desc
			),
			ranked as (
				select
					latest.*,
					row_number() over (
						partition by organization_id, project_id, request_id, classifier, role
						order by used_model, used_provider
					) = 1
					and not exists (
						select 1
						from ${contentFilterVerdict} copied
						where copied.hour_timestamp = ${hour}::timestamp
							and copied.organization_id = latest.organization_id
							and copied.project_id = latest.project_id
							and copied.request_id = latest.request_id
							and copied.classifier = latest.classifier
							and copied.role = latest.role
					) as first_for_request
				from latest
			)
			select
				${hour}::timestamp,
				organization_id,
				project_id,
				request_id,
				classifier,
				role,
				used_model,
				used_provider,
				api_key_id,
				created_at,
				first_for_request,
				case when classifier = 'internal' then coalesce(scope, 'full') else '' end,
				level,
				violation,
				blocked,
				moderation_failed,
				duration_ms,
				classifier_duration_ms,
				classifier_requests,
				image_duration_ms,
				case when violation then matched_categories end,
				case when first_for_request then category_scores end,
				case
					when first_for_request
						and jsonb_typeof(moderation_errors) = 'array'
						and jsonb_array_length(moderation_errors) > 0
					then moderation_errors
				end
			from ranked
			on conflict (
				hour_timestamp, organization_id, project_id, request_id, classifier,
				role, used_model, used_provider
			) do update set created_at = greatest(
				${contentFilterVerdict}.created_at,
				excluded.created_at
			)
			returning 1
			)
			select count(*)::int as copied from inserted
		`);
		const watermark = new Date(
			Math.max(to.getTime(), progress?.refreshedAt?.getTime() ?? 0),
		);
		await tx
			.insert(aggregationProgress)
			.values({
				job: VERDICT_PROGRESS_JOB,
				bucketTimestamp: start,
				refreshedAt: watermark,
				finalizedAt: final ? new Date(now) : null,
			})
			.onConflictDoUpdate({
				target: [aggregationProgress.job, aggregationProgress.bucketTimestamp],
				set: {
					refreshedAt: watermark,
					...(final ? { finalizedAt: new Date(now) } : {}),
				},
			});
		return Number(result.rows[0]?.copied ?? 0);
	});

	logger.debug(`Copied content filter verdicts for ${start.toISOString()}`, {
		copied,
		final,
	});
	return { copied };
}

/**
 * Delete a rolled-up hour's verdicts and its copy watermark, plus any earlier
 * hour already finalized, so the table holds only hours still being rolled up.
 * A later rollup of a deleted hour copies it from `log` again.
 */
export async function dropContentFilterVerdicts(targetHour: Date) {
	const start = hourStart(targetHour);
	await db.transaction(async (tx) => {
		const finalized = tx
			.select({ hour: aggregationProgress.bucketTimestamp })
			.from(aggregationProgress)
			.where(
				and(
					eq(aggregationProgress.job, "content-filter"),
					lt(aggregationProgress.bucketTimestamp, start),
					isNotNull(aggregationProgress.finalizedAt),
				),
			);
		await tx
			.delete(contentFilterVerdict)
			.where(
				sql`${contentFilterVerdict.hourTimestamp} = ${formatUTCTimestamp(start)}::timestamp or ${inArray(contentFilterVerdict.hourTimestamp, finalized)}`,
			);
		await tx
			.delete(aggregationProgress)
			.where(
				and(
					eq(aggregationProgress.job, VERDICT_PROGRESS_JOB),
					sql`(${aggregationProgress.bucketTimestamp} = ${formatUTCTimestamp(start)}::timestamp or ${inArray(aggregationProgress.bucketTimestamp, finalized)})`,
				),
			);
	});
}
