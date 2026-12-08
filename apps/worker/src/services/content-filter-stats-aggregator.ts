import {
	CONTENT_FILTER_SCORE_BUCKET_EDGES,
	CONTENT_FILTER_STATS_ALL_CATEGORY,
	contentFilterHourlyApiKeyStats,
	contentFilterHourlyLatencyStats,
	contentFilterHourlyModelStats,
	contentFilterHourlyScoreStats,
	contentFilterHourlyStats,
	contentFilterVerdict,
	db,
	eq,
	sql,
} from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { getLogRetentionCutoff } from "@llmgateway/shared/log-retention";

import { syncContentFilterVerdicts } from "./content-filter-verdicts.js";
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

// The three breakdowns of the counts. Per-request ones read one row per
// request (`firsts`), the per-model one every row.
const GRAINS = [
	{
		source: "firsts",
		keys: "organization_id, project_id, classifier, role, internal_scope",
		apiKey: "null::text",
		model: "null::text",
		provider: "null::text",
		scope: "internal_scope",
		byApiKey: false,
		byModel: false,
	},
	{
		source: "verdicts",
		keys: "organization_id, project_id, used_model, used_provider, classifier, role, internal_scope",
		apiKey: "null::text",
		model: "used_model",
		provider: "used_provider",
		scope: "internal_scope",
		byApiKey: false,
		byModel: true,
	},
	{
		source: "firsts",
		keys: "organization_id, project_id, api_key_id, classifier, role",
		apiKey: "api_key_id",
		model: "null::text",
		provider: "null::text",
		scope: "null::text",
		byApiKey: true,
		byModel: false,
	},
] as const;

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
 * that served the request and by the API key that sent it. Reads the hour's
 * contentFilterVerdict rows, copying only the `log` rows logged since the last
 * pass (`final` recopies the hour once); the admin dashboard only reads the
 * hourly rows.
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
 * `shadow` verdict is ignored.
 * The "all" rows also carry classifier durations, failed checks included.
 *
 * The same rows feed contentFilterHourlyLatencyStats: the classifier's own
 * duration per classifier and internal scope, platform wide, once per request,
 * and contentFilterHourlyScoreStats: each verdict's highest score per category,
 * bucketed, platform wide, once per request.
 */
export async function calculateContentFilterStatsForHour(
	targetHour: Date,
	options: { final?: boolean } = {},
) {
	const { start, startUtc } = hourWindow(targetHour);
	if (start < getLogRetentionCutoff()) {
		return { rows: 0, modelRows: 0, apiKeyRows: 0 };
	}

	await syncContentFilterVerdicts(start, options);

	// Per-request counts read the request's first verdict row; per-model counts
	// read every row, one per model the request touched. A retried request is
	// counted once per model; its retries share one API key.
	const result = await db.execute<ContentFilterStatsRow>(sql`
		with verdicts as (
			select * from ${contentFilterVerdict}
			where ${contentFilterVerdict.hourTimestamp} = ${startUtc}::timestamp
		),
		-- One row per request, classifier and role: the first model it touched.
		firsts as (
			select distinct on (organization_id, project_id, request_id, classifier, role) *
			from verdicts
			order by organization_id, project_id, request_id, classifier, role, used_model, used_provider
		),
		violations as (
			select verdicts.*, category
			from verdicts
			cross join lateral (
				select distinct category
				from jsonb_array_elements_text(
					case when jsonb_typeof(matched_categories) = 'array' then matched_categories else '[]'::jsonb end
				) as category
			) as categories
			where violation
		),
		first_violations as (
			select distinct on (organization_id, project_id, request_id, classifier, role, category) *
			from violations
			order by organization_id, project_id, request_id, classifier, role, category, used_model, used_provider
		)
		${sql.join(
			GRAINS.flatMap((grain) => [
				sql.raw(`
					select
						organization_id, project_id, ${grain.apiKey} as api_key_id,
						${grain.model} as used_model, ${grain.provider} as used_provider,
						'${CONTENT_FILTER_STATS_ALL_CATEGORY}' as category, classifier, role,
						${grain.scope} as internal_scope,
						count(*) filter (where violation or not moderation_failed)::int as sampled_count,
						count(*) filter (where violation)::int as violation_count,
						count(*) filter (where blocked)::int as blocked_count,
						coalesce(sum(duration_ms), 0)::bigint as duration_sum_ms,
						count(duration_ms)::int as duration_count,
						max(duration_ms)::int as duration_max_ms,
						${grain.byApiKey} as by_api_key, ${grain.byModel} as by_model,
						null::jsonb as latency, null::text as level, null::int[] as score_buckets
					from ${grain.source}
					group by ${grain.keys}
				`),
				sql.raw(`
					select
						organization_id, project_id, ${grain.apiKey} as api_key_id,
						${grain.model} as used_model, ${grain.provider} as used_provider,
						category, classifier, role, ${grain.scope} as internal_scope,
						0 as sampled_count, count(*)::int as violation_count, 0 as blocked_count,
						0::bigint as duration_sum_ms, 0 as duration_count, null::int as duration_max_ms,
						${grain.byApiKey} as by_api_key, ${grain.byModel} as by_model,
						null::jsonb as latency, null::text as level, null::int[] as score_buckets
					from ${grain.source === "firsts" ? "first_violations" : "violations"}
					group by ${grain.keys}, category
				`),
			]),
			sql.raw(" union all "),
		)}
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
		from firsts
		where classifier_duration_ms is not null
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
			from firsts
			cross join lateral (
				select entry.key as category, ${SCORE_BUCKET_SQL} as bucket
				from jsonb_each(
					case when jsonb_typeof(category_scores) = 'object' then category_scores else '{}'::jsonb end
				) as entry
				where jsonb_typeof(entry.value) = 'number'
			) as score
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
