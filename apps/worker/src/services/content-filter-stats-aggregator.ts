import {
	CONTENT_FILTER_SCORE_BUCKET_EDGES,
	CONTENT_FILTER_STATS_ALL_CATEGORY,
	contentFilterHourlyApiKeyStats,
	contentFilterHourlyLatencyStats,
	contentFilterHourlyModelStats,
	contentFilterHourlyScoreStats,
	contentFilterHourlyStats,
	db,
	eq,
	log,
	sql,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getLogRetentionCutoff } from "@llmgateway/shared/log-retention";

import { formatUTCTimestamp } from "./project-stats-aggregator.js";

const ONE_HOUR_MS = 60 * 60 * 1000;
const UPSERT_CHUNK_SIZE = 1000;

interface ContentFilterStatsRow extends Record<string, unknown> {
	organization_id: string;
	project_id: string;
	// Set only on the per-API-key rows; log.apiKeyId itself is never null.
	api_key_id: string | null;
	// Null on the per-(org, project) and per-API-key rows; log.usedModel itself
	// is never null.
	used_model: string | null;
	used_provider: string | null;
	category: string;
	classifier: string;
	role: NonNullable<ContentFilterStatsInsert["role"]>;
	// The internal classifier's scope; empty for other classifiers, null on the
	// per-API-key rows, which are not split by scope.
	internal_scope: string | null;
	sampled_count: number;
	violation_count: number;
	blocked_count: number;
	duration_sum_ms: string | number;
	duration_count: number;
	duration_max_ms: number | null;
	// Which grouping set produced the row; both false on the (org, project)
	// and latency rows.
	by_api_key: boolean;
	by_model: boolean;
	// Set only on the platform-wide latency rows.
	latency: ContentFilterLatency | null;
	// Set only on the platform-wide score histogram rows.
	level: string | null;
	score_buckets: number[] | null;
}

interface ContentFilterLatency {
	internalScope: string;
	checkCount: number;
	failedCount: number;
	classifierDurationSumMs: number;
	classifierDurationMaxMs: number | null;
	classifierDurationP50Ms: number | null;
	classifierDurationP95Ms: number | null;
	classifierDurationP99Ms: number | null;
	classifierRequestSum: number;
	imageCheckCount: number;
	imageDurationSumMs: number;
	imageDurationMaxMs: number | null;
	imageDurationP95Ms: number | null;
}

type ContentFilterStatsInsert = typeof contentFilterHourlyStats.$inferInsert;
type ContentFilterModelStatsInsert =
	typeof contentFilterHourlyModelStats.$inferInsert;
type ContentFilterApiKeyStatsInsert =
	typeof contentFilterHourlyApiKeyStats.$inferInsert;
type ContentFilterLatencyStatsInsert =
	typeof contentFilterHourlyLatencyStats.$inferInsert;
type ContentFilterScoreStatsInsert =
	typeof contentFilterHourlyScoreStats.$inferInsert;

// Bucket of a score as a plain CASE. Postgres inlines a lateral bucket into
// every SCORE_BUCKET_COUNTS_SQL filter, so the histogram groups by bucket
// first; evaluating it once per bucket per score was most of the rollup's CPU.
const SCORE_BUCKET_SQL = sql.raw(
	`case ${CONTENT_FILTER_SCORE_BUCKET_EDGES.map(
		(edge, bucket) =>
			`when entry.value::double precision <= ${edge} then ${bucket}`,
	).join(" ")} else ${CONTENT_FILTER_SCORE_BUCKET_EDGES.length} end`,
);
// One count per bucket, bucket 0 first; see CONTENT_FILTER_SCORE_BUCKET_EDGES.
const SCORE_BUCKET_COUNTS_SQL = sql.raw(
	`array[${Array.from(
		{ length: CONTENT_FILTER_SCORE_BUCKET_EDGES.length + 1 },
		(_, bucket) =>
			`coalesce(sum(scores) filter (where bucket = ${bucket}), 0)::int`,
	).join(", ")}]`,
);

function hourWindow(targetHour: Date) {
	const start = new Date(targetHour);
	start.setUTCMinutes(0, 0, 0);
	return {
		start,
		end: new Date(start.getTime() + ONE_HOUR_MS),
		startUtc: formatUTCTimestamp(start),
	};
}

/**
 * Roll up one hour of tiered content filter evaluations from
 * log.gatewayContentFilterEvaluation into per-(org, project) totals plus one
 * row per violated moderation category, and the same broken out by the model
 * that served the request and by the API key that sent it. Scans a single
 * hour of `log`, like the routing
 * telemetry rollup; the admin dashboard only reads the hourly rows.
 * Provider retries write one row per attempt under the same request id with
 * the evaluation copied onto each, so counts are per request id. Evaluations
 * whose moderation call failed never scored anything, so they are left out of
 * sampledCount to keep the violation rate honest during an outage; a partial
 * failure that still flagged a violation is sampled, so the rate stays <= 100%.
 *
 * Every row is keyed by classifier, role and, for the internal classifier, the
 * scope it read. Each shadow classifier on the evaluation adds its own rows
 * under role "shadow" (never blocked), so flag rates compare per classifier on
 * the same requests by grouping on classifier alone. The legacy single
 * `shadow` verdict is ignored. A fallback verdict adds a row under role
 * "fallback", counts only: it is one of the shadow verdicts, whose duration and
 * scores are already in the shadow rows.
 * The "all" rows also carry classifier durations, failed checks included.
 *
 * The same scan feeds contentFilterHourlyLatencyStats: the classifier's own
 * duration per classifier and internal scope, platform wide, once per request,
 * and contentFilterHourlyScoreStats: each verdict's highest score per category,
 * bucketed, platform wide, once per request.
 */
export async function calculateContentFilterStatsForHour(targetHour: Date) {
	const { start, startUtc } = hourWindow(targetHour);
	if (start < getLogRetentionCutoff()) {
		return { rows: 0, modelRows: 0, apiKeyRows: 0 };
	}

	// One scan of the hour: both branches read the CTE, so Postgres materializes
	// it, and each branch groups by (org, project), by the model and provider
	// that served the request, and by the API key that sent it, via grouping
	// sets. used_model and api_key_id are null on the rows not grouped by them.
	// A retried request is counted once per model it touched; its retries share
	// one API key.
	const result = await db.execute<ContentFilterStatsRow>(sql`
		with evaluations as (
			select
				${log.requestId} as request_id,
				${log.organizationId} as organization_id,
				${log.projectId} as project_id,
				${log.apiKeyId} as api_key_id,
				${log.usedModel} as used_model,
				${log.usedProvider} as used_provider,
				evaluation.classifier,
				evaluation.violation,
				evaluation.action,
				coalesce(evaluation.level, '') as level,
				evaluation."categoryScores" as category_scores,
				evaluation."matchedCategories" as matched_categories,
				coalesce(evaluation."moderationFailed", false) as moderation_failed,
				evaluation."durationMs" as duration_ms,
				evaluation."internalScope" as internal_scope,
				evaluation."classifierDurationMs" as classifier_duration_ms,
				evaluation."classifierRequests" as classifier_requests,
				evaluation."imageDurationMs" as image_duration_ms,
				evaluation.shadows,
				evaluation.fallback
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
				shadows jsonb,
				fallback jsonb
			)
			where ${log.createdAt} >= ${startUtc}::timestamp
				and ${log.createdAt} < ${startUtc}::timestamp + interval '1 hour'
				and ${log.gatewayContentFilterEvaluation} is not null
		),
		verdicts as (
			select
				request_id,
				organization_id,
				project_id,
				api_key_id,
				used_model,
				used_provider,
				level,
				case
					when verdict.classifier = 'internal' then coalesce(verdict.scope, 'full')
					else ''
				end as internal_scope,
				verdict.*,
				-- Retries copy the evaluation onto every attempt: sum each request's
				-- duration once overall and once per model it touched.
				row_number() over (
					partition by organization_id, project_id, request_id, verdict.role,
						verdict.classifier
				) = 1 as first_for_request,
				row_number() over (
					partition by organization_id, project_id, request_id, verdict.role,
						verdict.classifier, used_model, used_provider
				) = 1 as first_for_model
			from evaluations
			cross join lateral (
				select
					coalesce(classifier, 'openai') as classifier,
					'deciding' as role,
					coalesce(violation, false) as violation,
					action = 'blocked' as blocked,
					matched_categories,
					category_scores,
					moderation_failed,
					round(duration_ms)::bigint as duration_ms,
					internal_scope as scope,
					classifier_duration_ms,
					classifier_requests,
					image_duration_ms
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
					(shadow ->> 'imageDurationMs')::double precision
				from jsonb_array_elements(
					case when jsonb_typeof(shadows) = 'array' then shadows else '[]'::jsonb end
				) as shadow
				where shadow ->> 'classifier' is not null
				union all
				select
					fallback ->> 'classifier',
					'fallback',
					coalesce((fallback ->> 'violation')::boolean, false),
					fallback ->> 'action' = 'blocked',
					fallback -> 'matchedCategories',
					null::jsonb,
					false,
					null::bigint,
					fallback ->> 'internalScope',
					null::double precision,
					null::integer,
					null::double precision
				-- No classifier: no shadow had a verdict either.
				where fallback ->> 'classifier' is not null
			) as verdict
		)
		select
			organization_id,
			project_id,
			api_key_id,
			used_model,
			used_provider,
			${CONTENT_FILTER_STATS_ALL_CATEGORY} as category,
			classifier,
			role,
			internal_scope,
			count(distinct request_id) filter (where violation or not moderation_failed)::int as sampled_count,
			count(distinct request_id) filter (where violation)::int as violation_count,
			count(distinct request_id) filter (where blocked)::int as blocked_count,
			coalesce(
				case when grouping(used_model) = 1
					then sum(duration_ms) filter (where first_for_request)
					else sum(duration_ms) filter (where first_for_model)
				end,
				0
			)::bigint as duration_sum_ms,
			count(distinct request_id) filter (where duration_ms is not null)::int as duration_count,
			max(duration_ms)::int as duration_max_ms,
			grouping(api_key_id) = 0 as by_api_key,
			grouping(used_model) = 0 as by_model,
			null::jsonb as latency,
			null::text as level,
			null::int[] as score_buckets
		from verdicts
		group by grouping sets (
			(organization_id, project_id, classifier, role, internal_scope),
			(organization_id, project_id, used_model, used_provider, classifier, role, internal_scope),
			(organization_id, project_id, api_key_id, classifier, role)
		)
		union all
		select
			organization_id,
			project_id,
			api_key_id,
			used_model,
			used_provider,
			category,
			classifier,
			role,
			internal_scope,
			0 as sampled_count,
			count(distinct request_id)::int as violation_count,
			0 as blocked_count,
			0::bigint as duration_sum_ms,
			0 as duration_count,
			null::int as duration_max_ms,
			grouping(api_key_id) = 0 as by_api_key,
			grouping(used_model) = 0 as by_model,
			null::jsonb as latency,
			null::text as level,
			null::int[] as score_buckets
		from verdicts
		cross join lateral jsonb_array_elements_text(
			coalesce(matched_categories, '[]'::jsonb)
		) as category
		where violation
		group by grouping sets (
			(organization_id, project_id, classifier, role, internal_scope, category),
			(organization_id, project_id, used_model, used_provider, classifier, role, internal_scope, category),
			(organization_id, project_id, api_key_id, classifier, role, category)
		)
		union all
		select
			'' as organization_id,
			'' as project_id,
			null::text as api_key_id,
			null::text as used_model,
			null::text as used_provider,
			${CONTENT_FILTER_STATS_ALL_CATEGORY} as category,
			classifier,
			-- Unused on latency rows, which are not split by role.
			min(role) as role,
			internal_scope,
			0 as sampled_count,
			0 as violation_count,
			0 as blocked_count,
			0::bigint as duration_sum_ms,
			0 as duration_count,
			null::int as duration_max_ms,
			false as by_api_key,
			false as by_model,
			jsonb_build_object(
				'internalScope', internal_scope,
				'checkCount', count(*),
				'failedCount', count(*) filter (where moderation_failed),
				'classifierDurationSumMs', round(sum(classifier_duration_ms)),
				'classifierDurationMaxMs', round(max(classifier_duration_ms)),
				'classifierDurationP50Ms', round(percentile_cont(0.5) within group (order by classifier_duration_ms)),
				'classifierDurationP95Ms', round(percentile_cont(0.95) within group (order by classifier_duration_ms)),
				'classifierDurationP99Ms', round(percentile_cont(0.99) within group (order by classifier_duration_ms)),
				'classifierRequestSum', coalesce(sum(classifier_requests), 0),
				'imageCheckCount', count(image_duration_ms),
				'imageDurationSumMs', coalesce(round(sum(image_duration_ms)), 0),
				'imageDurationMaxMs', round(max(image_duration_ms)),
				'imageDurationP95Ms', round(percentile_cont(0.95) within group (order by image_duration_ms))
			) as latency,
			null::text as level,
			null::int[] as score_buckets
		from verdicts
		where first_for_request and classifier_duration_ms is not null
		-- Not split by role: a classifier never both decides and shadows a request.
		group by classifier, internal_scope
		union all
		select
			'' as organization_id,
			'' as project_id,
			null::text as api_key_id,
			null::text as used_model,
			null::text as used_provider,
			category,
			classifier,
			role,
			internal_scope,
			0 as sampled_count,
			0 as violation_count,
			0 as blocked_count,
			0::bigint as duration_sum_ms,
			0 as duration_count,
			null::int as duration_max_ms,
			false as by_api_key,
			false as by_model,
			null::jsonb as latency,
			level,
			${SCORE_BUCKET_COUNTS_SQL} as score_buckets
		-- Count per bucket first, so the bucket is computed once per score.
		from (
			select score.category, classifier, role, internal_scope, level, score.bucket,
				count(*) as scores
			from verdicts
			cross join lateral (
				select entry.key as category, ${SCORE_BUCKET_SQL} as bucket
				from jsonb_each(
					case when jsonb_typeof(category_scores) = 'object' then category_scores else '{}'::jsonb end
				) as entry
				where jsonb_typeof(entry.value) = 'number'
			) as score
			where first_for_request
			group by score.category, classifier, role, internal_scope, level, score.bucket
		) as score_counts
		group by category, classifier, role, internal_scope, level
	`);

	const values: ContentFilterStatsInsert[] = [];
	const modelValues: ContentFilterModelStatsInsert[] = [];
	const apiKeyValues: ContentFilterApiKeyStatsInsert[] = [];
	const latencyValues: ContentFilterLatencyStatsInsert[] = [];
	const scoreValues: ContentFilterScoreStatsInsert[] = [];
	for (const row of result.rows) {
		if (row.score_buckets) {
			scoreValues.push({
				hourTimestamp: start,
				category: row.category,
				classifier: row.classifier,
				role: row.role,
				internalScope: row.internal_scope ?? "",
				level: row.level ?? "",
				scoreBuckets: row.score_buckets.map(Number),
			});
			continue;
		}
		if (row.latency) {
			latencyValues.push({
				hourTimestamp: start,
				classifier: row.classifier,
				...row.latency,
			});
			continue;
		}
		if (row.by_api_key) {
			if (row.api_key_id === null) {
				throw new Error("content filter API key row without an api_key_id");
			}
			apiKeyValues.push({
				hourTimestamp: start,
				organizationId: row.organization_id,
				projectId: row.project_id,
				apiKeyId: row.api_key_id,
				category: row.category,
				classifier: row.classifier,
				role: row.role,
				sampledCount: Number(row.sampled_count),
				violationCount: Number(row.violation_count),
				blockedCount: Number(row.blocked_count),
			});
			continue;
		}
		const counts: ContentFilterStatsInsert = {
			hourTimestamp: start,
			organizationId: row.organization_id,
			projectId: row.project_id,
			category: row.category,
			classifier: row.classifier,
			role: row.role,
			internalScope: row.internal_scope ?? "",
			sampledCount: Number(row.sampled_count),
			violationCount: Number(row.violation_count),
			blockedCount: Number(row.blocked_count),
			durationSumMs: Number(row.duration_sum_ms),
			durationCount: Number(row.duration_count),
			durationMaxMs:
				row.duration_max_ms === null ? null : Number(row.duration_max_ms),
		};
		if (!row.by_model) {
			values.push(counts);
		} else {
			if (row.used_model === null || row.used_provider === null) {
				throw new Error("content filter model row without a used model");
			}
			modelValues.push({
				...counts,
				usedModel: row.used_model,
				usedProvider: row.used_provider,
			});
		}
	}

	// Replace the hour rather than only upserting it: a key the recount no longer
	// produces would otherwise linger, such as a row the pre-classifier rollup
	// wrote under the "openai" column default for requests another classifier
	// actually decided.
	await db.transaction(async (tx) => {
		await tx
			.delete(contentFilterHourlyStats)
			.where(eq(contentFilterHourlyStats.hourTimestamp, start));
		await tx
			.delete(contentFilterHourlyModelStats)
			.where(eq(contentFilterHourlyModelStats.hourTimestamp, start));
		await tx
			.delete(contentFilterHourlyApiKeyStats)
			.where(eq(contentFilterHourlyApiKeyStats.hourTimestamp, start));
		await tx
			.delete(contentFilterHourlyLatencyStats)
			.where(eq(contentFilterHourlyLatencyStats.hourTimestamp, start));
		await tx
			.delete(contentFilterHourlyScoreStats)
			.where(eq(contentFilterHourlyScoreStats.hourTimestamp, start));
		if (latencyValues.length > 0) {
			await tx.insert(contentFilterHourlyLatencyStats).values(latencyValues);
		}
		for (let i = 0; i < scoreValues.length; i += UPSERT_CHUNK_SIZE) {
			await tx
				.insert(contentFilterHourlyScoreStats)
				.values(scoreValues.slice(i, i + UPSERT_CHUNK_SIZE));
		}

		for (let i = 0; i < values.length; i += UPSERT_CHUNK_SIZE) {
			await tx
				.insert(contentFilterHourlyStats)
				.values(values.slice(i, i + UPSERT_CHUNK_SIZE))
				.onConflictDoUpdate({
					target: [
						contentFilterHourlyStats.hourTimestamp,
						contentFilterHourlyStats.organizationId,
						contentFilterHourlyStats.projectId,
						contentFilterHourlyStats.category,
						contentFilterHourlyStats.classifier,
						contentFilterHourlyStats.role,
						contentFilterHourlyStats.internalScope,
					],
					set: {
						sampledCount: sql`excluded.sampled_count`,
						violationCount: sql`excluded.violation_count`,
						blockedCount: sql`excluded.blocked_count`,
						durationSumMs: sql`excluded.duration_sum_ms`,
						durationCount: sql`excluded.duration_count`,
						durationMaxMs: sql`excluded.duration_max_ms`,
						updatedAt: new Date(),
					},
				});
		}

		for (let i = 0; i < modelValues.length; i += UPSERT_CHUNK_SIZE) {
			await tx
				.insert(contentFilterHourlyModelStats)
				.values(modelValues.slice(i, i + UPSERT_CHUNK_SIZE))
				.onConflictDoUpdate({
					target: [
						contentFilterHourlyModelStats.hourTimestamp,
						contentFilterHourlyModelStats.organizationId,
						contentFilterHourlyModelStats.projectId,
						contentFilterHourlyModelStats.usedModel,
						contentFilterHourlyModelStats.usedProvider,
						contentFilterHourlyModelStats.category,
						contentFilterHourlyModelStats.classifier,
						contentFilterHourlyModelStats.role,
						contentFilterHourlyModelStats.internalScope,
					],
					set: {
						sampledCount: sql`excluded.sampled_count`,
						violationCount: sql`excluded.violation_count`,
						blockedCount: sql`excluded.blocked_count`,
						durationSumMs: sql`excluded.duration_sum_ms`,
						durationCount: sql`excluded.duration_count`,
						durationMaxMs: sql`excluded.duration_max_ms`,
						updatedAt: new Date(),
					},
				});
		}

		for (let i = 0; i < apiKeyValues.length; i += UPSERT_CHUNK_SIZE) {
			await tx
				.insert(contentFilterHourlyApiKeyStats)
				.values(apiKeyValues.slice(i, i + UPSERT_CHUNK_SIZE))
				.onConflictDoUpdate({
					target: [
						contentFilterHourlyApiKeyStats.hourTimestamp,
						contentFilterHourlyApiKeyStats.organizationId,
						contentFilterHourlyApiKeyStats.projectId,
						contentFilterHourlyApiKeyStats.apiKeyId,
						contentFilterHourlyApiKeyStats.category,
						contentFilterHourlyApiKeyStats.classifier,
						contentFilterHourlyApiKeyStats.role,
					],
					set: {
						sampledCount: sql`excluded.sampled_count`,
						violationCount: sql`excluded.violation_count`,
						blockedCount: sql`excluded.blocked_count`,
						updatedAt: new Date(),
					},
				});
		}
	});

	logger.debug(`Recorded content filter stats for ${start.toISOString()}`, {
		rows: values.length,
		modelRows: modelValues.length,
		apiKeyRows: apiKeyValues.length,
		scoreRows: scoreValues.length,
	});

	return {
		rows: values.length,
		modelRows: modelValues.length,
		apiKeyRows: apiKeyValues.length,
	};
}
