import { z } from "zod";

import {
	and,
	CONTENT_FILTER_STATS_ALL_CATEGORY,
	contentFilterHourlyErrorStats,
	contentFilterHourlyStats,
	db,
	desc,
	eq,
	gte,
	inArray,
	ne,
	or,
	sql,
} from "@llmgateway/db";

import type { SQL, contentFilterHourlyModelStats } from "@llmgateway/db";

/**
 * Sample floor under which a violation rate says nothing: organizations below
 * it are flagged and ranked last by rate, and their rate is not shown.
 */
export const RATE_MIN_SAMPLED = 20;

type StatsTable =
	typeof contentFilterHourlyStats | typeof contentFilterHourlyModelStats;
type StatsKey =
	| StatsTable["organizationId"]
	| (typeof contentFilterHourlyModelStats)["usedModel" | "usedProvider"];
type StatsRole = "deciding" | "shadow";

export const coverageSchema = z.object({
	// Requests checked, failed checks included. A lower bound when
	// checkedCountExact is false: hours rolled up before check durations were
	// recorded do not say how many checks failed.
	checkedCount: z.number(),
	checkedCountExact: z.boolean(),
	// Checks that ended without a full verdict, including those that could only
	// read part of the request: checkedCount - sampledCount.
	failedCount: z.number(),
	// How far to trust the violation rate next to it.
	rateStatus: z.enum(["ok", "not_enough_scored", "mostly_failed"]),
});

export type Coverage = z.infer<typeof coverageSchema>;

// Most frequent moderation error in the hours with failed deciding checks.
// Counts errors, not checks: one check can fail several calls, one that had
// nothing it could score fails without an error, and one that was flagged from
// a partial read is scored yet records its errors.
export const mainFailureSchema = z.object({
	source: z.string(),
	kind: z.string(),
	status: z.number(),
	errorCount: z.number(),
});

type MainFailure = z.infer<typeof mainFailureSchema>;

const categoryCountSchema = z.object({
	category: z.string(),
	violationCount: z.number(),
});

type CategoryCount = z.infer<typeof categoryCountSchema>;

// One shadow classifier's verdicts. Classifiers, and the scopes the internal
// one read, are never added up: they score the same requests.
export const shadowSchema = z.object({
	classifier: z.string(),
	internalScope: z.string(),
	sampledCount: z.number(),
	violationCount: z.number(),
	violationRate: z.number(),
	coverage: coverageSchema,
	topCategories: z.array(categoryCountSchema),
});

type Shadow = z.infer<typeof shadowSchema>;

/**
 * Checks behind one "all" row. Every evaluation records a duration, failed ones
 * included, so durationCount is the number of requests checked. Rows from
 * before durations were recorded hold 0 there: at least the sampled requests
 * were checked, and at least one, since the rollup only writes a row for a
 * checked request.
 */
function checkedInRow(stats: StatsTable): SQL {
	return sql`greatest(${stats.durationCount}, ${stats.sampledCount}, 1)`;
}

/** Totals over "all" rows of one role; the query still filters the category. */
export function verdictColumns(stats: StatsTable, role: StatsRole) {
	const ofRole = sql`filter (where ${stats.role} = ${sql.raw(`'${role}'`)})`;
	return {
		sampledCount: sql<number>`coalesce(sum(${stats.sampledCount}) ${ofRole}, 0)::int`,
		violationCount: sql<number>`coalesce(sum(${stats.violationCount}) ${ofRole}, 0)::int`,
		blockedCount: sql<number>`coalesce(sum(${stats.blockedCount}) ${ofRole}, 0)::int`,
		checkedCount: sql<number>`coalesce(sum(${checkedInRow(stats)}) ${ofRole}, 0)::int`,
		checkedCountExact: sql<boolean>`coalesce(bool_and(${stats.durationCount} >= greatest(${stats.sampledCount}, 1)) ${ofRole}, true)`,
	};
}

interface CheckCounts {
	sampledCount: number;
	checkedCount: number;
	checkedCountExact: boolean;
}

export function toCoverage(row: CheckCounts): Coverage {
	const sampledCount = Number(row.sampledCount);
	const checkedCount = Number(row.checkedCount);
	const failedCount = checkedCount - sampledCount;
	return {
		checkedCount,
		checkedCountExact: row.checkedCountExact,
		failedCount,
		rateStatus:
			sampledCount < RATE_MIN_SAMPLED
				? "not_enough_scored"
				: failedCount > sampledCount
					? "mostly_failed"
					: "ok",
	};
}

/** Coverage of several disjoint groups of requests, such as time buckets. */
export function sumCoverage(rows: CheckCounts[]): Coverage {
	return toCoverage({
		sampledCount: rows.reduce((sum, row) => sum + Number(row.sampledCount), 0),
		checkedCount: rows.reduce((sum, row) => sum + Number(row.checkedCount), 0),
		checkedCountExact: rows.every((row) => row.checkedCountExact),
	});
}

/**
 * The "failed" and "shadow" rankings of whatever `keys` identify: organizations
 * unless given. Left join `shadowRank` on `onShadowRank` and group by
 * `shadowViolations`. Without `having`, rows lacking the gap come last, tied.
 */
export function gapRanking(
	stats: StatsTable,
	sort: string,
	slice?: SQL,
	keys: StatsKey[] = [stats.organizationId],
) {
	const deciding = verdictColumns(stats, "deciding");
	const failed = sql`(${deciding.checkedCount} - ${deciding.sampledCount})`;
	const perClassifier = and(
		slice,
		eq(stats.role, "shadow"),
		eq(stats.category, CONTENT_FILTER_STATS_ALL_CATEGORY),
		// Only the shadow ranking needs it; elsewhere nothing is scanned.
		sort === "shadow" ? undefined : sql`false`,
	);
	const columns = sql.join(keys, sql`, `);
	const names = sql.join(
		keys.map((key) => sql.identifier(key.name)),
		sql`, `,
	);
	// The shadow classifier that flagged most, never a sum across classifiers.
	const shadowRank = sql`(
		select ${names}, max(violations) as violations
		from (
			select ${columns}, sum(${stats.violationCount}) as violations
			from ${stats}
			where ${perClassifier}
			group by ${columns}, ${stats.classifier}, ${stats.internalScope}
		) as per_classifier
		group by ${names}
	) as shadow_rank`;
	const shadowViolations = sql`shadow_rank.violations`;
	const flagged = sql`coalesce(${shadowViolations}, 0)`;
	return {
		shadowRank,
		onShadowRank: and(
			...keys.map(
				(key) => sql`shadow_rank.${sql.identifier(key.name)} = ${key}`,
			),
		),
		shadowViolations,
		// An organization the deciding classifier never scored must not fall
		// under the row limit, so those come first, then the ones without a
		// usable rate.
		failed: {
			having: sql`${failed} > 0`,
			orderBy: [
				desc(sql`(${deciding.sampledCount} = 0)`),
				desc(
					sql`(${failed} > 0 and (${deciding.sampledCount} < ${RATE_MIN_SAMPLED} or ${failed} > ${deciding.sampledCount}))`,
				),
				desc(failed),
			],
		},
		// Same for the ones only a shadow classifier flagged.
		shadow: {
			having: sql`${flagged} > 0`,
			orderBy: [
				desc(sql`(${flagged} > 0 and ${deciding.violationCount} = 0)`),
				desc(flagged),
			],
		},
	};
}

export function topCategories(
	counts: CategoryCount[],
	limit: number,
): CategoryCount[] {
	return [...counts]
		.sort(
			(a, b) =>
				b.violationCount - a.violationCount ||
				a.category.localeCompare(b.category),
		)
		.slice(0, limit);
}

/**
 * Per organization: the deciding categories, and each shadow classifier's
 * totals and categories. One query for both, over the rows `where` selects.
 */
export async function loadVerdictBreakdown(
	stats: StatsTable,
	where: SQL | undefined,
	categoryLimit: number,
) {
	const shadow = verdictColumns(stats, "shadow");
	const rows = await db
		.select({
			organizationId: stats.organizationId,
			role: stats.role,
			classifier: stats.classifier,
			internalScope: stats.internalScope,
			category: stats.category,
			violationCount: sql<number>`coalesce(sum(${stats.violationCount}), 0)::int`,
			sampledCount: shadow.sampledCount,
			checkedCount: shadow.checkedCount,
			checkedCountExact: shadow.checkedCountExact,
		})
		.from(stats)
		.where(
			and(
				where,
				// A fallback verdict is already counted under its shadow role.
				inArray(stats.role, ["deciding", "shadow"]),
				or(
					eq(stats.role, "shadow"),
					ne(stats.category, CONTENT_FILTER_STATS_ALL_CATEGORY),
				),
			),
		)
		.groupBy(
			stats.organizationId,
			stats.role,
			stats.classifier,
			stats.internalScope,
			stats.category,
		);

	const deciding = new Map<string, Map<string, number>>();
	const shadows = new Map<string, Shadow[]>();
	const shadowCategories = new Map<string, CategoryCount[]>();
	const shadowKey = (row: {
		organizationId: string;
		classifier: string;
		internalScope: string;
	}) => JSON.stringify([row.organizationId, row.classifier, row.internalScope]);
	for (const row of rows) {
		const violationCount = Number(row.violationCount);
		if (row.role === "deciding") {
			// Each request has one deciding classifier, so these do add up.
			const counts =
				deciding.get(row.organizationId) ?? new Map<string, number>();
			counts.set(
				row.category,
				(counts.get(row.category) ?? 0) + violationCount,
			);
			deciding.set(row.organizationId, counts);
		} else if (row.category === CONTENT_FILTER_STATS_ALL_CATEGORY) {
			const sampledCount = Number(row.sampledCount);
			const list = shadows.get(row.organizationId) ?? [];
			list.push({
				classifier: row.classifier,
				internalScope: row.internalScope,
				sampledCount,
				violationCount,
				violationRate: sampledCount > 0 ? violationCount / sampledCount : 0,
				coverage: toCoverage(row),
				topCategories: [],
			});
			shadows.set(row.organizationId, list);
		} else {
			const key = shadowKey(row);
			const list = shadowCategories.get(key) ?? [];
			list.push({ category: row.category, violationCount });
			shadowCategories.set(key, list);
		}
	}

	return {
		decidingCategories: (organizationId: string): CategoryCount[] =>
			topCategories(
				[...(deciding.get(organizationId) ?? [])].map(
					([category, violationCount]) => ({ category, violationCount }),
				),
				categoryLimit,
			),
		shadows: (organizationId: string): Shadow[] =>
			(shadows.get(organizationId) ?? [])
				.map((shadow) => ({
					...shadow,
					topCategories: topCategories(
						shadowCategories.get(shadowKey({ organizationId, ...shadow })) ??
							[],
						categoryLimit,
					),
				}))
				.sort(
					(a, b) =>
						b.violationCount - a.violationCount ||
						a.classifier.localeCompare(b.classifier) ||
						a.internalScope.localeCompare(b.internalScope),
				),
	};
}

/**
 * Most frequent error where the deciding checks of each organization failed. The
 * error rollup has no role, so an error counts only when its classifier failed a
 * deciding check in the same project and hour and ran no shadow check there. It
 * does not say which check an error came from either.
 */
export async function loadMainFailures(
	organizationIds: string[],
	windowStart: Date,
): Promise<Map<string, MainFailure>> {
	const failures = new Map<string, MainFailure>();
	if (organizationIds.length === 0) {
		return failures;
	}
	const stats = contentFilterHourlyStats;
	const errors = contentFilterHourlyErrorStats;
	// Both rollups stacked and matched by a window, not joined: a join probes
	// the error rollup once per organization and hour.
	const result = await db.execute<{
		organization_id: string;
		source: string;
		kind: string;
		status: number;
		error_count: number;
	}>(sql`
		select organization_id, source, kind, status, sum(error_count)::int as error_count
		from (
			select *,
				sum(deciding_failed) over same_checks as deciding_failed_sum,
				bool_or(is_shadow) over same_checks as has_shadow
			from (
				select
					${stats.organizationId}, ${stats.projectId}, ${stats.hourTimestamp}, ${stats.classifier},
					case when ${stats.role} = 'deciding' then greatest(${stats.durationCount} - ${stats.sampledCount}, 0) else 0 end as deciding_failed,
					${stats.role} = 'shadow' as is_shadow,
					null::text as source, null::text as kind, null::int as status, 0 as error_count
				from ${stats}
				where ${and(
					inArray(stats.organizationId, organizationIds),
					gte(stats.hourTimestamp, windowStart),
					eq(stats.category, CONTENT_FILTER_STATS_ALL_CATEGORY),
				)}
				union all
				select
					${errors.organizationId}, ${errors.projectId}, ${errors.hourTimestamp}, ${errors.classifier},
					0, false, ${errors.source}, ${errors.kind}, ${errors.status}, ${errors.errorCount}
				from ${errors}
				where ${and(
					inArray(errors.organizationId, organizationIds),
					gte(errors.hourTimestamp, windowStart),
				)}
			) as stacked
			window same_checks as (partition by organization_id, project_id, hour_timestamp, classifier)
		) as matched
		where source is not null and deciding_failed_sum > 0 and not has_shadow
		group by organization_id, source, kind, status
		order by error_count desc, source, kind, status
	`);
	for (const row of result.rows) {
		if (!failures.has(row.organization_id)) {
			failures.set(row.organization_id, {
				source: row.source,
				kind: row.kind,
				status: Number(row.status),
				errorCount: Number(row.error_count),
			});
		}
	}
	return failures;
}
