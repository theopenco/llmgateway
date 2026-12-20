import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware, getAdminRole } from "@/middleware/admin.js";
import { createRoute } from "@/utils/create-route.js";

import {
	and,
	childSafetyStatActions,
	childSafetyStatTiers,
	db,
	desc,
	eq,
	gte,
	HASH_MATCH_TRIGGERS,
	inArray,
	sql,
	tables,
} from "@llmgateway/db";

import type { ServerTypes } from "@/vars.js";

/**
 * Child-safety detections by evidence tier, from the hourly rollup the
 * gateway writes (never `log`), plus the hash-match track from review hits.
 * Full-access admins only; no customer route reads either table.
 */
export const adminChildSafetyStats = new OpenAPIHono<ServerTypes>();

adminChildSafetyStats.use("/*", adminMiddleware);

const stats = tables.childSafetyHourlyStats;
const hit = tables.childSafetyReviewHit;
const reviewCase = tables.childSafetyReviewCase;
const payload = tables.contentFilterFlaggedPayload;

const PERIOD_DAYS = ["1", "7", "30", "90"] as const;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const tierRowSchema = z.object({
	tier: z.enum(childSafetyStatTiers),
	media: z.string(),
	kind: z.string(),
	source: z.string(),
	matchType: z.string(),
	confirmed: z.boolean(),
	action: z.enum(childSafetyStatActions),
	count: z.number(),
});

const organizationRowSchema = z.object({
	organizationId: z.string(),
	organizationName: z.string().nullable(),
	hashCsam: z.number(),
	hashOther: z.number(),
	hashLogOnly: z.number(),
	mediaClassifier: z.number(),
	text: z.number(),
});

const hashMatchSchema = z.object({
	hitId: z.string(),
	createdAt: z.string(),
	organizationId: z.string(),
	organizationName: z.string().nullable(),
	trigger: z.string(),
	caseId: z.string(),
	caseStatus: z.string(),
	matches: z.array(
		z.object({
			lists: z.array(z.string()),
			matchType: z.string().nullable(),
			// Null on older hits that did not record it per image.
			confirmed: z.boolean().nullable(),
		}),
	),
	flaggedPayloadId: z.string().nullable(),
	viewed: z.boolean(),
	reportedAt: z.string().nullable(),
});

const getStats = createRoute({
	method: "get",
	path: "/content-filter/child-safety-stats",
	request: {
		query: z.object({
			days: z.enum(PERIOD_DAYS).default("7").optional(),
			orgId: z.string().optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						from: z.string(),
						to: z.string(),
						tiers: z.array(tierRowSchema),
						organizations: z.array(organizationRowSchema),
						hashMatches: z.object({
							total: z.number(),
							unreviewed: z.number(),
							unreported: z.number(),
							oldestUnreviewedAt: z.string().nullable(),
							items: z.array(hashMatchSchema),
						}),
					}),
				},
			},
			description: "Child-safety detections by evidence tier.",
		},
	},
});

interface HitImage {
	verdict?: unknown;
	matchType?: unknown;
	confirmedCsam?: unknown;
	sources?: unknown;
}

function hitImages(details: Record<string, unknown> | null): HitImage[] {
	const images = details?.images;
	return Array.isArray(images)
		? images.filter(
				(image): image is HitImage =>
					image !== null && typeof image === "object",
			)
		: [];
}

function unique(values: string[]): string[] {
	return [...new Set(values)].sort();
}

const sumWhere = (tier: (typeof childSafetyStatTiers)[number]) =>
	sql<number>`coalesce(sum(${stats.count}) filter (where ${stats.tier} = ${tier}), 0)::int`;

adminChildSafetyStats.openapi(getStats, async (c) => {
	const user = c.get("user");
	if (!user || getAdminRole(user) !== "admin") {
		throw new HTTPException(403, {
			message: "Child-safety stats require full admin access",
		});
	}
	const query = c.req.valid("query");
	const to = new Date();
	const periodMs = Number(query.days ?? "7") * DAY_MS;
	const from = new Date(to.getTime() - periodMs);
	// Hour buckets start on the hour: include the one the window starts in.
	const fromHour = new Date(Math.floor(from.getTime() / HOUR_MS) * HOUR_MS);
	const statsWhere = and(
		gte(stats.hourTimestamp, fromHour),
		query.orgId ? eq(stats.organizationId, query.orgId) : undefined,
	);

	const tierRows = await db
		.select({
			tier: stats.tier,
			media: stats.media,
			kind: stats.kind,
			source: stats.source,
			matchType: stats.matchType,
			confirmed: stats.confirmed,
			action: stats.action,
			count: sql<number>`sum(${stats.count})::int`,
		})
		.from(stats)
		.where(statsWhere)
		.groupBy(
			stats.tier,
			stats.media,
			stats.kind,
			stats.source,
			stats.matchType,
			stats.confirmed,
			stats.action,
		);

	const hashCsam = sumWhere("hash_csam");
	const hashOther = sumWhere("hash_other");
	const organizations = await db
		.select({
			organizationId: stats.organizationId,
			organizationName: tables.organization.name,
			hashCsam,
			hashOther,
			hashLogOnly: sumWhere("hash_log_only"),
			mediaClassifier: sumWhere("media_classifier"),
			text: sumWhere("text"),
		})
		.from(stats)
		.leftJoin(
			tables.organization,
			eq(tables.organization.id, stats.organizationId),
		)
		.where(statsWhere)
		.groupBy(stats.organizationId, tables.organization.name)
		// Any hash match first, then by total.
		.orderBy(desc(hashCsam), desc(hashOther), desc(sql`sum(${stats.count})`))
		.limit(50);

	const hitWhere = and(
		inArray(hit.trigger, [...HASH_MATCH_TRIGGERS]),
		gte(hit.createdAt, from),
		query.orgId ? eq(hit.organizationId, query.orgId) : undefined,
	);
	// Summaries cover every match in the window; only the list is capped.
	const reported = sql`exists (select 1 from ${payload} where ${payload.requestId} = ${hit.requestId} and ${payload.organizationId} = ${hit.organizationId} and ${payload.reportedAt} is not null)`;
	const open = sql`${reviewCase.status} = 'open'`;
	const [summary] = await db
		.select({
			total: sql<number>`count(*)::int`,
			unreviewed: sql<number>`(count(*) filter (where ${open}))::int`,
			unreported: sql<number>`(count(*) filter (where not ${reported}))::int`,
			// UTC ISO text: the column has no zone.
			oldestUnreviewedAt: sql<
				string | null
			>`to_char(min(${hit.createdAt}) filter (where ${open}), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
		})
		.from(hit)
		.innerJoin(reviewCase, eq(reviewCase.id, hit.caseId))
		.where(hitWhere);

	const hits = await db
		.select({
			hitId: hit.id,
			createdAt: hit.createdAt,
			organizationId: hit.organizationId,
			organizationName: tables.organization.name,
			trigger: hit.trigger,
			requestId: hit.requestId,
			details: hit.details,
			caseId: reviewCase.id,
			caseStatus: reviewCase.status,
		})
		.from(hit)
		.innerJoin(reviewCase, eq(reviewCase.id, hit.caseId))
		.leftJoin(
			tables.organization,
			eq(tables.organization.id, hit.organizationId),
		)
		.where(hitWhere)
		.orderBy(desc(hit.createdAt))
		.limit(100);

	// Request ids come from callers: key preserved payloads by organization too.
	const payloadKey = (organizationId: string, requestId: string) =>
		JSON.stringify([organizationId, requestId]);
	const requestIds = unique(hits.map((row) => row.requestId));
	const payloads =
		requestIds.length === 0
			? []
			: await db
					.select({
						id: payload.id,
						organizationId: payload.organizationId,
						requestId: payload.requestId,
						reportedAt: payload.reportedAt,
						createdAt: payload.createdAt,
					})
					.from(payload)
					.where(
						and(
							inArray(payload.requestId, requestIds),
							inArray(
								payload.organizationId,
								unique(hits.map((row) => row.organizationId)),
							),
						),
					)
					.orderBy(desc(payload.createdAt));
	const payloadByRequest = new Map<string, (typeof payloads)[number]>();
	for (const row of payloads) {
		const key = payloadKey(row.organizationId, row.requestId);
		const known = payloadByRequest.get(key);
		// A reported copy wins; otherwise the newest.
		if (!known || (!known.reportedAt && row.reportedAt)) {
			payloadByRequest.set(key, row);
		}
	}
	const payloadIds = [...payloadByRequest.values()].map((row) => row.id);
	const viewedRows =
		payloadIds.length === 0
			? []
			: await db
					.selectDistinct({ resourceId: tables.platformAuditLog.resourceId })
					.from(tables.platformAuditLog)
					.where(
						and(
							eq(
								tables.platformAuditLog.action,
								"content_filter_flagged_payload.view",
							),
							inArray(tables.platformAuditLog.resourceId, payloadIds),
						),
					);
	const viewed = new Set(viewedRows.map((row) => row.resourceId));

	const items = hits.map((row) => {
		const matched = hitImages(row.details).filter(
			(image) => image.verdict === "match",
		);
		const confirmedHit = row.trigger.endsWith("_csam_match");
		const preserved =
			payloadByRequest.get(payloadKey(row.organizationId, row.requestId)) ??
			null;
		return {
			hitId: row.hitId,
			createdAt: row.createdAt.toISOString(),
			organizationId: row.organizationId,
			organizationName: row.organizationName ?? null,
			trigger: row.trigger,
			caseId: row.caseId,
			caseStatus: row.caseStatus,
			matches: matched.map((image) => ({
				lists: Array.isArray(image.sources)
					? unique(
							image.sources.filter(
								(source): source is string => typeof source === "string",
							),
						)
					: [],
				matchType: typeof image.matchType === "string" ? image.matchType : null,
				// Per image when recorded; older hits only say it for a lone match.
				confirmed:
					typeof image.confirmedCsam === "boolean"
						? image.confirmedCsam
						: !confirmedHit
							? false
							: matched.length === 1
								? true
								: null,
			})),
			flaggedPayloadId: preserved?.id ?? null,
			viewed: preserved ? viewed.has(preserved.id) : false,
			reportedAt: preserved?.reportedAt?.toISOString() ?? null,
		};
	});

	return c.json({
		from: from.toISOString(),
		to: to.toISOString(),
		tiers: tierRows,
		organizations: organizations.map((row) => ({
			...row,
			organizationName: row.organizationName ?? null,
		})),
		hashMatches: {
			total: summary?.total ?? 0,
			unreviewed: summary?.unreviewed ?? 0,
			unreported: summary?.unreported ?? 0,
			oldestUnreviewedAt: summary?.oldestUnreviewedAt ?? null,
			items,
		},
	});
});
