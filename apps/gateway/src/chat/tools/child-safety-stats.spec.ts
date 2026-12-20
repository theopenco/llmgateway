import { afterEach, describe, expect, test } from "vitest";

import { waitForPendingWork } from "@/lib/pending-work.js";

import { childSafetyTextKind, db, eq, tables } from "@llmgateway/db";

import {
	mediaChildSafetyStats,
	recordTextChildSafetyStat,
} from "./child-safety-stats.js";

import type { ImageSafetyOutcome } from "./image-safety.js";

const outcome = (
	images: ImageSafetyOutcome["images"],
	action: ImageSafetyOutcome["action"] = "blocked",
): ImageSafetyOutcome => ({
	action,
	flagged: true,
	incomplete: false,
	durationMs: 0,
	images,
});

describe("mediaChildSafetyStats", () => {
	test("puts known-CSAM, other list, classifier and log-only hits in their own tiers", () => {
		const stats = mediaChildSafetyStats(
			outcome([
				{
					index: 0,
					verdict: "match",
					category: "csam",
					score: 1,
					matchType: "exact",
					confirmedCsam: true,
					signals: [{ source: "list-a", verdict: "match" }],
				},
				{
					index: 1,
					verdict: "match",
					category: "exploitative",
					score: 1,
					matchType: "near",
					confirmedCsam: false,
					signals: [{ source: "list-b", verdict: "match" }],
				},
				{
					index: 2,
					verdict: "suspected",
					category: "csam",
					score: 0.9,
					confirmedCsam: false,
					signals: [{ source: "list-c", verdict: "match" }],
				},
				{ index: 3, verdict: "clear", score: null, confirmedCsam: false },
			]),
			"org",
			"image",
		);
		expect(stats).toEqual([
			expect.objectContaining({
				tier: "hash_csam",
				source: "list-a",
				matchType: "exact",
				confirmed: true,
				action: "blocked",
			}),
			expect.objectContaining({
				tier: "hash_other",
				kind: "exploitative",
				source: "list-b",
				confirmed: false,
			}),
			expect.objectContaining({ tier: "media_classifier", kind: "csam" }),
			expect.objectContaining({
				tier: "hash_log_only",
				source: "list-c",
				action: "log_only",
			}),
		]);
	});

	test("an unconfirmed match in a csam category stays in the known-CSAM tier, marked unconfirmed", () => {
		const [stat] = mediaChildSafetyStats(
			outcome(
				[
					{
						index: 0,
						verdict: "match",
						category: "csam",
						score: 1,
						matchType: "exact",
						confirmedCsam: false,
					},
				],
				"logged",
			),
			"org",
			"video",
		);
		expect(stat).toMatchObject({
			tier: "hash_csam",
			confirmed: false,
			media: "video",
			action: "logged",
		});
	});
});

describe("childSafetyTextKind", () => {
	const base = {
		imageCount: 0,
		matchedInputTypes: ["text"],
		blocked: false,
		endpoint: "chat",
		model: "gpt-4o",
	};

	test("separates text only, an attached image, a flagged image and generated output", () => {
		expect(childSafetyTextKind(base)).toBe("text_only");
		expect(childSafetyTextKind({ ...base, imageCount: 1 })).toBe(
			"image_attached",
		);
		expect(
			childSafetyTextKind({ ...base, matchedInputTypes: ["text", "image"] }),
		).toBe("image_matched");
		expect(childSafetyTextKind({ ...base, endpoint: "videos" })).toBe(
			"output_generated",
		);
		// Blocked before the provider: nothing was generated.
		expect(
			childSafetyTextKind({ ...base, endpoint: "videos", blocked: true }),
		).toBe("text_only");
	});
});

describe("recordTextChildSafetyStat", () => {
	const ORG = "cs-stats-text";
	const record = (matchedGroups: ("csam" | "sexual")[]) =>
		recordTextChildSafetyStat({
			evaluation: {
				violation: true,
				matchedGroups,
				action: "logged",
				matchedInputTypes: ["text"],
			},
			messages: [{ role: "user", content: "hello" }],
			context: {
				requestId: "req-text-stat",
				organizationId: ORG,
				projectId: "project",
				apiKeyId: "key",
			},
			origin: { endpoint: "chat", model: "gpt-4o", zeroDataRetention: false },
		});

	afterEach(async () => {
		await db
			.delete(tables.childSafetyHourlyStats)
			.where(eq(tables.childSafetyHourlyStats.organizationId, ORG));
	});

	test("counts csam-group flags only", async () => {
		record(["sexual"]);
		record(["csam", "sexual"]);
		await waitForPendingWork(10_000);
		const rows = await db.query.childSafetyHourlyStats.findMany({
			where: { organizationId: { eq: ORG } },
		});
		expect(rows).toEqual([
			expect.objectContaining({
				tier: "text",
				kind: "text_only",
				action: "logged",
				count: 1,
			}),
		]);
	});
});
