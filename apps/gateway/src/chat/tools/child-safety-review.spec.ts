import { describe, expect, test } from "vitest";

import {
	defaultChildSafetyReviewSettings,
	INTERNAL_CLASSIFIER_MODEL,
} from "@llmgateway/shared";

import { detectChildSafetyHit } from "./child-safety-review.js";

import type { ContentFilterCheckResult } from "./content-filter-classifier.js";
import type { OpenAIModerationResult } from "./openai-content-filter.js";

const settings = { ...defaultChildSafetyReviewSettings(), enabled: true };

function check(
	classifier: ContentFilterCheckResult["classifier"],
	results: OpenAIModerationResult[],
	verdicts: Record<string, unknown>[] = [],
): ContentFilterCheckResult {
	return {
		classifier,
		flagged: false,
		model: classifier,
		upstreamRequestId: null,
		results,
		responses:
			verdicts.length > 0
				? [{ model: INTERNAL_CLASSIFIER_MODEL, results: verdicts }]
				: [],
		errors: [],
		durationMs: 1,
	};
}

const minors = (score: number, inputType?: "text" | "image") => ({
	category_scores: { "sexual/minors": score },
	...(inputType ? { input_type: inputType } : {}),
});

const csam = (score: number) => ({
	block: true,
	score,
	reasons: ["minor_sexual_content"],
});

describe("detectChildSafetyHit", () => {
	test("an OpenAI image score alone is a hit", () => {
		expect(
			detectChildSafetyHit(
				[check("openai", [minors(0.1), minors(0.93, "image")])],
				settings,
			),
		).toMatchObject({ trigger: "image_minors", score: 0.93 });
	});

	test("an image delegated by the internal classifier counts", () => {
		expect(
			detectChildSafetyHit(
				[check("internal", [minors(0.95, "image")])],
				settings,
			),
		).toMatchObject({ trigger: "image_minors" });
	});

	test("no scored image is never an image hit", () => {
		expect(
			detectChildSafetyHit([check("openai", [minors(0.2)])], {
				...settings,
				imageMinorsThreshold: 0.5,
			}),
		).toBeNull();
	});

	test("a text score from one classifier is never a hit", () => {
		expect(
			detectChildSafetyHit([check("openai", [minors(0.99)])], settings),
		).toBeNull();
		expect(
			detectChildSafetyHit(
				[check("internal", [{ flagged: true }], [csam(0.99)])],
				settings,
			),
		).toBeNull();
	});

	test("OpenAI and internal csam together are a hit at the lower score", () => {
		expect(
			detectChildSafetyHit(
				[
					check("openai", [minors(0.96)]),
					check("internal", [{ flagged: true }], [csam(0.91)]),
				],
				settings,
			),
		).toMatchObject({
			trigger: "minors_and_csam",
			score: 0.91,
			openaiMinorsScore: 0.96,
			internalCsamScore: 0.91,
		});
	});

	test("an internal block on another rule is not csam", () => {
		expect(
			detectChildSafetyHit(
				[
					check("openai", [minors(0.96)]),
					check(
						"internal",
						[{ flagged: true }],
						[{ block: true, score: 0.99, reasons: ["malware_dropper"] }],
					),
				],
				settings,
			),
		).toBeNull();
	});

	test("thresholds are configurable", () => {
		const checks = [check("openai", [minors(0.7, "image")])];
		expect(detectChildSafetyHit(checks, settings)).toBeNull();
		expect(
			detectChildSafetyHit(checks, { ...settings, imageMinorsThreshold: 0.6 }),
		).toMatchObject({ trigger: "image_minors" });
	});
});
