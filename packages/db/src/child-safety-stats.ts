import { and, eq, inArray, lt, notInArray, notLike, sql } from "drizzle-orm";

import { models } from "@llmgateway/models";
import { toFallbackPayloadClassifier } from "@llmgateway/shared/flagged-payload";

import { db } from "./db.js";
import {
	childSafetyHourlyStats,
	childSafetyReviewHit,
	contentFilterFlaggedPayload,
} from "./schema.js";

import type {
	ChildSafetyStatAction,
	ChildSafetyStatDirection,
	ChildSafetyStatTier,
} from "./schema.js";

/** Categories the screening service uses for known child sexual abuse. */
export const CHILD_SAFETY_CSAM_CATEGORIES: ReadonlySet<string> = new Set([
	"csam",
	"csam_generated",
]);

export interface ChildSafetyStat {
	organizationId: string;
	tier: ChildSafetyStatTier;
	action: ChildSafetyStatAction;
	media?: string;
	/** Defaults to input: the customer's request. */
	direction?: ChildSafetyStatDirection;
	kind?: string;
	source?: string;
	matchType?: string;
	confirmed?: boolean;
	count?: number;
}

export type ChildSafetyTextKind =
	"text_only" | "image_attached" | "image_matched" | "output_generated";

/** The model returns images (declared output, or an image-generation mapping). */
export function modelEmitsImages(model: string | null | undefined): boolean {
	if (!model) {
		return false;
	}
	const id = model.slice(model.lastIndexOf("/") + 1);
	const info = models.find((entry) => entry.id === id) as
		| {
				output?: readonly string[];
				providers: readonly { imageGenerations?: boolean }[];
		  }
		| undefined;
	return (
		info?.output?.includes("image") === true ||
		info?.providers.some((provider) => provider.imageGenerations === true) ===
			true
	);
}

/**
 * What a moderation-classifier flag rests on: text alone, flagged text with an
 * image attached that the classifier did not flag (image safety may still have
 * screened it), an image the classifier flagged, or a request that went on to
 * generate media nobody keeps.
 */
export function childSafetyTextKind(options: {
	imageCount: number;
	matchedInputTypes: readonly string[] | null | undefined;
	blocked: boolean;
	endpoint: string;
	model: string | null | undefined;
}): ChildSafetyTextKind {
	if (options.matchedInputTypes?.includes("image")) {
		return "image_matched";
	}
	if (
		!options.blocked &&
		(options.endpoint === "videos" || modelEmitsImages(options.model))
	) {
		return "output_generated";
	}
	return options.imageCount > 0 ? "image_attached" : "text_only";
}

export function childSafetyStatHour(at: Date): Date {
	const hour = new Date(at);
	hour.setUTCMinutes(0, 0, 0);
	return hour;
}

function bucketRow(
	stat: ChildSafetyStat,
	hourTimestamp: Date,
	backfilled: boolean,
): typeof childSafetyHourlyStats.$inferInsert {
	return {
		hourTimestamp,
		organizationId: stat.organizationId,
		tier: stat.tier,
		media: stat.media ?? "",
		direction: stat.direction ?? "input",
		kind: stat.kind ?? "",
		source: stat.source ?? "",
		matchType: stat.matchType ?? "",
		confirmed: stat.confirmed ?? false,
		action: stat.action,
		count: stat.count ?? 1,
		backfilled,
	};
}

/** Sum rows that share a bucket: Postgres rejects an upsert hitting one row twice. */
function mergeBuckets(
	rows: Iterable<typeof childSafetyHourlyStats.$inferInsert>,
): (typeof childSafetyHourlyStats.$inferInsert)[] {
	const merged = new Map<string, typeof childSafetyHourlyStats.$inferInsert>();
	for (const row of rows) {
		const key = JSON.stringify({ ...row, count: 0 });
		const existing = merged.get(key);
		if (existing) {
			existing.count = (existing.count ?? 0) + (row.count ?? 0);
		} else {
			merged.set(key, { ...row });
		}
	}
	return [...merged.values()];
}

function bucketTarget() {
	const t = childSafetyHourlyStats;
	return [
		t.hourTimestamp,
		t.organizationId,
		t.tier,
		t.media,
		t.direction,
		t.kind,
		t.source,
		t.matchType,
		t.confirmed,
		t.action,
	];
}

/** Add detections to their hourly buckets in one statement. */
export async function recordChildSafetyStats(
	stats: readonly ChildSafetyStat[],
	now: Date = new Date(),
): Promise<void> {
	const hourTimestamp = childSafetyStatHour(now);
	const rows = mergeBuckets(
		stats.map((stat) => bucketRow(stat, hourTimestamp, false)),
	);
	if (rows.length === 0) {
		return;
	}
	const t = childSafetyHourlyStats;
	await db
		.insert(t)
		.values(rows)
		.onConflictDoUpdate({
			target: bucketTarget(),
			set: {
				count: sql`${t.count} + excluded.count`,
				backfilled: false,
				updatedAt: now,
			},
		});
}

/** Image and video safety triggers on review hits. */
const MEDIA_TRIGGERS = [
	"image_csam_match",
	"image_unconfirmed_match",
	"image_csam_classifier",
	"video_csam_match",
	"video_unconfirmed_match",
	"video_csam_classifier",
];

export interface ChildSafetyBackfillRow extends ChildSafetyStat {
	hourTimestamp: Date;
}

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/**
 * Rebuild hourly counts before `until` from what is already stored:
 * - text tier: preserved payloads in the csam group (deciding text classifiers
 *   only: the live count leaves fallback verdicts out too);
 * - media tiers: image and video review hits (their per-image verdicts).
 * Anything never stored (log-only hits, unpreserved or expired payloads,
 * findings that opened no case) cannot be rebuilt.
 */
export async function computeChildSafetyBackfill(
	until: Date,
): Promise<ChildSafetyBackfillRow[]> {
	const p = contentFilterFlaggedPayload;
	// Timestamps are stored as UTC without a zone: format the hour as UTC ISO so
	// the driver's local-time parsing cannot shift it.
	const hour = sql<string>`to_char(date_trunc('hour', ${p.createdAt}), 'YYYY-MM-DD"T"HH24:00:00"Z"')`;
	const imageMatched = sql<boolean>`coalesce(${p.matchedInputTypes} @> '["image"]'::jsonb, false)`;
	const hasImages = sql<boolean>`${p.imageCount} > 0`;
	const textGroups = await db
		.select({
			hour,
			organizationId: p.organizationId,
			action: p.action,
			endpoint: p.endpoint,
			model: p.model,
			imageMatched,
			hasImages,
			count: sql<number>`count(*)::int`,
		})
		.from(p)
		.where(
			and(
				lt(p.createdAt, until),
				sql`${p.matchedGroups} @> '["csam"]'::jsonb`,
				notInArray(p.classifier, ["image_safety", "video_safety"]),
				notLike(p.classifier, toFallbackPayloadClassifier("%")),
			),
		)
		.groupBy(
			hour,
			p.organizationId,
			p.action,
			p.endpoint,
			p.model,
			imageMatched,
			hasImages,
		);
	const rows: ChildSafetyBackfillRow[] = textGroups.map((group) => {
		const blocked = group.action === "blocked";
		return {
			hourTimestamp: new Date(group.hour),
			organizationId: group.organizationId,
			tier: "text",
			media: "text",
			kind: childSafetyTextKind({
				imageCount: group.hasImages ? 1 : 0,
				matchedInputTypes: group.imageMatched ? ["image"] : ["text"],
				blocked,
				endpoint: group.endpoint,
				model: group.model,
			}),
			action: blocked ? "blocked" : "logged",
			count: group.count,
		};
	});

	const h = childSafetyReviewHit;
	const hits = await db
		.select({
			createdAt: h.createdAt,
			organizationId: h.organizationId,
			trigger: h.trigger,
			details: h.details,
		})
		.from(h)
		.where(and(lt(h.createdAt, until), inArray(h.trigger, MEDIA_TRIGGERS)));
	for (const hit of hits) {
		const details = record(hit.details);
		const images = Array.isArray(details?.images) ? details.images : [];
		const media = hit.trigger.startsWith("video_") ? "video" : "image";
		const direction: ChildSafetyStatDirection =
			details?.direction === "output" ? "output" : "input";
		const action = details?.action === "blocked" ? "blocked" : "logged";
		const confirmedHit = hit.trigger.endsWith("_csam_match");
		const matchedImages = images.filter(
			(value) => record(value)?.verdict === "match",
		).length;
		for (const value of images) {
			const image = record(value);
			const category =
				typeof image?.category === "string" ? image.category : "";
			const base = {
				hourTimestamp: childSafetyStatHour(hit.createdAt),
				organizationId: hit.organizationId,
				media,
				direction,
				kind: category,
				action,
			} as const;
			if (image?.verdict === "match") {
				const sources = Array.isArray(image.sources) ? image.sources : [];
				// Hits record per-image confirmation; older ones only the hit's
				// trigger, which says which image only when one matched.
				const confirmed =
					typeof image.confirmedCsam === "boolean"
						? image.confirmedCsam
						: confirmedHit && matchedImages === 1;
				rows.push({
					...base,
					tier:
						confirmed || CHILD_SAFETY_CSAM_CATEGORIES.has(category)
							? "hash_csam"
							: "hash_other",
					source: typeof sources[0] === "string" ? sources[0] : "",
					matchType: typeof image.matchType === "string" ? image.matchType : "",
					confirmed,
				});
			} else if (image?.verdict === "suspected") {
				rows.push({ ...base, tier: "media_classifier" });
			}
		}
	}
	return rows;
}

/** The first hour the gateway counted live; null before any live count. */
export async function firstLiveChildSafetyHour(): Promise<Date | null> {
	const t = childSafetyHourlyStats;
	const [row] = await db
		.select({
			hour: sql<Date | null>`min(${t.hourTimestamp})`.mapWith(t.hourTimestamp),
		})
		.from(t)
		.where(eq(t.backfilled, false));
	return row?.hour ?? null;
}

/**
 * Write backfilled buckets, replacing what a previous run wrote for them, so
 * reruns are idempotent. Hours from the first live hour on are skipped, and a
 * live bucket is never overwritten: live counting is the record there, even
 * when `until` was set too late.
 */
export async function writeChildSafetyBackfill(
	rows: readonly ChildSafetyBackfillRow[],
): Promise<{ written: number; skipped: number }> {
	const firstLive = await firstLiveChildSafetyHour();
	const buckets = mergeBuckets(
		rows.map((row) => bucketRow(row, row.hourTimestamp, true)),
	);
	const values = buckets.filter(
		(row) => !firstLive || row.hourTimestamp.getTime() < firstLive.getTime(),
	);
	const t = childSafetyHourlyStats;
	let written = 0;
	for (let i = 0; i < values.length; i += 500) {
		const result = await db
			.insert(t)
			.values(values.slice(i, i + 500))
			.onConflictDoUpdate({
				target: bucketTarget(),
				set: { count: sql`excluded.count`, updatedAt: new Date() },
				setWhere: eq(t.backfilled, true),
			})
			.returning({ id: t.id });
		written += result.length;
	}
	return { written, skipped: buckets.length - written };
}
