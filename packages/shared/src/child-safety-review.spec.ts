import { afterEach, describe, expect, test, vi } from "vitest";

import { accountBlockMessage } from "./account-block.js";
import {
	CHILD_SAFETY_REVIEW_BLOCK_REASON,
	CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
	childSafetyReviewSettingsSchema,
	defaultChildSafetyReviewSettings,
	isChildSafetyAutoSuspendEligible,
} from "./child-safety-review.js";
import { parseContentFilterSettings } from "./content-filter.js";

const DAY = 86_400_000;
const now = new Date("2026-12-15T12:00:00Z");
const ago = (days: number) => {
	const ageMs = days * DAY;
	return { createdAt: new Date(now.getTime() - ageMs) };
};

describe("child-safety review settings", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test("hosted: on and strict, also for stored settings without the field", () => {
		vi.stubEnv("HOSTED", "true");
		expect(defaultChildSafetyReviewSettings()).toEqual({
			enabled: true,
			imageMinorsThreshold: 0.9,
			openaiMinorsThreshold: 0.9,
			internalCsamThreshold: 0.9,
			autoSuspend: true,
			autoSuspendMaxOrgAgeDays: 30,
			autoSuspendMaxLifetimeSpend: 1000,
		});
		expect(
			parseContentFilterSettings(JSON.stringify({ enabled: true }))
				.childSafetyReview,
		).toEqual(defaultChildSafetyReviewSettings());
	});

	test("self-hosted: off until an admin enables it", () => {
		vi.stubEnv("HOSTED", "");
		expect(defaultChildSafetyReviewSettings()).toMatchObject({
			enabled: false,
			autoSuspend: false,
		});
		expect(
			parseContentFilterSettings(JSON.stringify({ enabled: true }))
				.childSafetyReview,
		).toMatchObject({ enabled: false, autoSuspend: false });
	});

	test("refuses thresholds below the floor", () => {
		expect(
			childSafetyReviewSettingsSchema.safeParse({ imageMinorsThreshold: 0.4 })
				.success,
		).toBe(false);
	});

	test("auto-suspends only young, low-spend organizations", () => {
		const s = { ...defaultChildSafetyReviewSettings(), autoSuspend: true };
		expect(isChildSafetyAutoSuspendEligible(s, ago(2), 100, now)).toBe(true);
		expect(isChildSafetyAutoSuspendEligible(s, ago(45), 0, now)).toBe(false);
		expect(isChildSafetyAutoSuspendEligible(s, ago(2), 1000, now)).toBe(false);
		expect(
			isChildSafetyAutoSuspendEligible(
				{ ...s, autoSuspend: false },
				ago(2),
				0,
				now,
			),
		).toBe(false);
	});

	test("never shows the internal reason code to customers", () => {
		expect(accountBlockMessage(CHILD_SAFETY_REVIEW_BLOCK_REASON)).toBe(
			CHILD_SAFETY_REVIEW_SUSPENDED_MESSAGE,
		);
		expect(accountBlockMessage("Key sharing")).toBe(
			"Your account has been blocked. Reason: Key sharing",
		);
	});
});
