import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { getContentFilterSettings } from "@/lib/content-filter-settings.js";
import { getTokenWindowStartDate } from "@/lib/stats-window.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import {
	CONTENT_FILTER_SCORE_BUCKET_EDGES,
	contentFilterHourlyScoreStats,
	db,
	gte,
	sql,
} from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";

export const adminContentFilterScores = new OpenAPIHono<ServerTypes>();

adminContentFilterScores.use("/*", adminMiddleware);

const windowSchema = z.enum(["24h", "7d", "30d"]);

// The shared stats-window helpers name the 24-hour window "1d".
const STATS_WINDOW: Record<z.infer<typeof windowSchema>, string> = {
	"24h": "1d",
	"7d": "7d",
	"30d": "30d",
};

const scoresResponseSchema = z
	.object({
		window: windowSchema,
		// Upper bounds of buckets 0..n-2; the last bucket is above the last edge.
		bucketEdges: z.array(z.number()),
		csamScoreThreshold: z.number(),
		// First hour with data; later than the window start while the rollup
		// has not covered the whole window yet.
		earliestHour: z.string().nullable(),
		histograms: z.array(
			z.object({
				classifier: z.string(),
				// Input the internal classifier read; empty for the other classifiers.
				internalScope: z.string(),
				level: z.string(),
				category: z.string(),
				// Scored requests per bucket, bucketEdges.length + 1 entries.
				buckets: z.array(z.number()),
				scoredCount: z.number(),
			}),
		),
	})
	.openapi({});

const getScores = createRoute({
	method: "get",
	path: "/content-filter/scores",
	request: {
		query: z.object({
			window: windowSchema.default("7d").optional(),
		}),
	},
	responses: {
		200: {
			content: { "application/json": { schema: scoresResponseSchema } },
			description:
				"Moderation score histograms per classifier, tier level and category, deciding and shadow runs combined, from the hourly rollup.",
		},
	},
});

interface ScoreBucketRow extends Record<string, unknown> {
	classifier: string;
	internal_scope: string;
	level: string;
	category: string;
	bucket: number;
	count: number | string;
}

adminContentFilterScores.openapi(getScores, async (c) => {
	const window = c.req.valid("query").window ?? "7d";
	const windowStart = getTokenWindowStartDate(STATS_WINDOW[window]);
	const stats = contentFilterHourlyScoreStats;

	// Grouped by classifier, not role, like the classifier comparison.
	const [result, [earliest], settings] = await Promise.all([
		db.execute<ScoreBucketRow>(sql`
			select
				${stats.classifier} as classifier,
				${stats.internalScope} as internal_scope,
				${stats.level} as level,
				${stats.category} as category,
				(entry.ordinality - 1)::int as bucket,
				sum(entry.count)::bigint as count
			from ${stats}
			cross join lateral unnest(${stats.scoreBuckets}) with ordinality as entry(count, ordinality)
			where ${gte(stats.hourTimestamp, windowStart)}
			group by 1, 2, 3, 4, 5
		`),
		db
			.select({
				hour: sql<
					string | null
				>`to_char(min(${stats.hourTimestamp}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
			})
			.from(stats)
			.where(gte(stats.hourTimestamp, windowStart)),
		getContentFilterSettings(),
	]);

	const bucketCount = CONTENT_FILTER_SCORE_BUCKET_EDGES.length + 1;
	const histograms = new Map<
		string,
		{
			classifier: string;
			internalScope: string;
			level: string;
			category: string;
			buckets: number[];
			scoredCount: number;
		}
	>();
	for (const row of result.rows) {
		if (row.bucket >= bucketCount) {
			continue;
		}
		const key = JSON.stringify([
			row.classifier,
			row.internal_scope,
			row.level,
			row.category,
		]);
		let histogram = histograms.get(key);
		if (!histogram) {
			histogram = {
				classifier: row.classifier,
				internalScope: row.internal_scope,
				level: row.level,
				category: row.category,
				buckets: Array.from({ length: bucketCount }, () => 0),
				scoredCount: 0,
			};
			histograms.set(key, histogram);
		}
		const count = Number(row.count);
		histogram.buckets[row.bucket] = count;
		histogram.scoredCount += count;
	}

	return c.json({
		window,
		bucketEdges: [...CONTENT_FILTER_SCORE_BUCKET_EDGES],
		csamScoreThreshold: settings.csamScoreThreshold,
		earliestHour: earliest?.hour ?? null,
		histograms: Array.from(histograms.values()).sort(
			(a, b) =>
				a.classifier.localeCompare(b.classifier) ||
				a.internalScope.localeCompare(b.internalScope) ||
				a.level.localeCompare(b.level) ||
				a.category.localeCompare(b.category),
		),
	});
});
