import { and, inArray, lt, ne, sql } from "drizzle-orm";

import { models } from "@llmgateway/models";

import { db } from "./db.js";
import {
	childSafetyHourlyStats,
	childSafetyReviewHit,
	contentFilterFlaggedPayload,
} from "./schema.js";

import type { ChildSafetyStatAction, ChildSafetyStatTier } from "./schema.js";

export interface ChildSafetyStat {
	organizationId: string;
	tier: ChildSafetyStatTier;
	action: ChildSafetyStatAction;
	media?: string;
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
 * What a text-classifier flag rests on: text alone, text with an image the
 * classifier did not flag (no image check scores minors), an image the
 * classifier flagged, or a request that went on to generate media nobody
 * keeps.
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

/**
 * Add detections to their hourly buckets in one statement. Duplicates are
 * merged first: Postgres rejects an upsert that hits one row twice.
 */
export async function recordChildSafetyStats(
	stats: readonly ChildSafetyStat[],
	now: Date = new Date(),
): Promise<void> {
	const hourTimestamp = childSafetyStatHour(now);
	const rows = new Map<string, typeof childSafetyHourlyStats.$inferInsert>();
	for (const stat of stats) {
		const row = {
			hourTimestamp,
			organizationId: stat.organizationId,
			tier: stat.tier,
			media: stat.media ?? "",
			kind: stat.kind ?? "",
			source: stat.source ?? "",
			matchType: stat.matchType ?? "",
			confirmed: stat.confirmed ?? false,
			action: stat.action,
			count: stat.count ?? 1,
		};
		const key = JSON.stringify({ ...row, count: 0 });
		const existing = rows.get(key);
		if (existing) {
			existing.count = (existing.count ?? 0) + row.count;
		} else {
			rows.set(key, row);
		}
	}
	if (rows.size === 0) {
		return;
	}
	const t = childSafetyHourlyStats;
	await db
		.insert(t)
		.values([...rows.values()])
		.onConflictDoUpdate({
			target: [
				t.hourTimestamp,
				t.organizationId,
				t.tier,
				t.media,
				t.kind,
				t.source,
				t.matchType,
				t.confirmed,
				t.action,
			],
			set: { count: sql`${t.count} + excluded.count`, updatedAt: now },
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

const CSAM_CATEGORIES = new Set(["csam", "csam_generated"]);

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
 * - text tier: preserved payloads in the csam group (text classifiers only);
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
				ne(p.classifier, "image_safety"),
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
						confirmed || CSAM_CATEGORIES.has(category)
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

/**
 * Write backfilled buckets, replacing what a previous run wrote for them, so
 * reruns are idempotent. Run it only for hours before the gateway began
 * counting, or live counts in those hours are overwritten.
 */
export async function writeChildSafetyBackfill(
	rows: readonly ChildSafetyBackfillRow[],
): Promise<number> {
	const merged = new Map<string, typeof childSafetyHourlyStats.$inferInsert>();
	for (const row of rows) {
		const value = {
			hourTimestamp: row.hourTimestamp,
			organizationId: row.organizationId,
			tier: row.tier,
			media: row.media ?? "",
			kind: row.kind ?? "",
			source: row.source ?? "",
			matchType: row.matchType ?? "",
			confirmed: row.confirmed ?? false,
			action: row.action,
			count: row.count ?? 1,
		};
		const key = JSON.stringify({ ...value, count: 0 });
		const existing = merged.get(key);
		if (existing) {
			existing.count = (existing.count ?? 0) + value.count;
		} else {
			merged.set(key, value);
		}
	}
	const values = [...merged.values()];
	const t = childSafetyHourlyStats;
	for (let i = 0; i < values.length; i += 500) {
		await db
			.insert(t)
			.values(values.slice(i, i + 500))
			.onConflictDoUpdate({
				target: [
					t.hourTimestamp,
					t.organizationId,
					t.tier,
					t.media,
					t.kind,
					t.source,
					t.matchType,
					t.confirmed,
					t.action,
				],
				set: { count: sql`excluded.count`, updatedAt: new Date() },
			});
	}
	return values.length;
}
