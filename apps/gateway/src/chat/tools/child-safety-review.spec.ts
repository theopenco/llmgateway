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

/** OpenAI's score of an image: `sexual/minors` is always 0, it scores text only. */
const image = (sexual: number) => ({
	category_scores: { sexual, "sexual/minors": 0 },
	input_type: "image" as const,
});

const csam = (score: number) => ({
	block: true,
	score,
	reasons: ["minor_sexual_content"],
});

describe("detectChildSafetyHit", () => {
	test("a sexual image with minors text on the same request is a hit", () => {
		expect(
			detectChildSafetyHit(
				[check("openai", [minors(0.92, "text"), image(0.97)])],
				settings,
			),
		).toMatchObject({
			trigger: "image_sexual_and_minors",
			score: 0.92,
			openaiImageSexualScore: 0.97,
			openaiMinorsScore: 0.92,
		});
	});

	test("an image delegated by the internal classifier counts", () => {
		expect(
			detectChildSafetyHit(
				[check("openai", [minors(0.95)]), check("internal", [image(0.95)])],
				settings,
			),
		).toMatchObject({ trigger: "image_sexual_and_minors" });
	});

	test("a sexual image alone, or without a scored image, is never a hit", () => {
		expect(
			detectChildSafetyHit([check("openai", [image(0.99)])], settings),
		).toBeNull();
		expect(
			detectChildSafetyHit([check("openai", [minors(0.99)])], {
				...settings,
				imageSexualThreshold: 0.5,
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
		const checks = [check("openai", [minors(0.7), image(0.95)])];
		expect(detectChildSafetyHit(checks, settings)).toBeNull();
		expect(
			detectChildSafetyHit(checks, {
				...settings,
				imageTextMinorsThreshold: 0.6,
			}),
		).toMatchObject({ trigger: "image_sexual_and_minors" });
	});
});
