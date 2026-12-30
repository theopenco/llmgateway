import { describe, expect, it } from "vitest";

import {
	mainFailureLabel,
	rateLabel,
	scoredLabel,
} from "./content-filter-coverage";

const coverage = {
	checkedCount: 200,
	checkedCountExact: true,
	failedCount: 0,
	rateStatus: "ok" as const,
};

describe("content filter coverage labels", () => {
	it("shows a rate only when enough checks were scored", () => {
		expect(
			rateLabel({ sampledCount: 200, violationRate: 0, coverage }),
		).toEqual({ text: "0%", warning: null });
		expect(
			rateLabel({
				sampledCount: 5,
				violationRate: 0,
				coverage: { ...coverage, rateStatus: "not_enough_scored" },
			}),
		).toEqual({ text: "Not enough scored", warning: null });
		expect(
			rateLabel({
				sampledCount: 50,
				violationRate: 0,
				coverage: { ...coverage, rateStatus: "mostly_failed" },
			}),
		).toEqual({ text: "0%", warning: "most checks failed" });
	});

	it("applies the sample floor where failed checks are not recorded", () => {
		expect(rateLabel({ sampledCount: 19, violationRate: 0 }).text).toBe(
			"Not enough scored",
		);
		expect(rateLabel({ sampledCount: 20, violationRate: 0.05 }).text).toBe(
			"5%",
		);
	});

	it("says when the number of checks is only a lower bound", () => {
		expect(scoredLabel(40, coverage)).toBe("scored 40 of 200");
		expect(scoredLabel(40, { ...coverage, checkedCountExact: false })).toBe(
			"scored 40 of at least 200",
		);
		// A provider sums its models, so a retried request counts more than once.
		expect(scoredLabel(40, coverage, true)).toBe(
			"scored 40 of 200, per model tried",
		);
		// Per API key nothing says how many checks failed.
		expect(scoredLabel(40)).toBe("scored 40, failures unknown");
	});

	it("names the most frequent error and counts it as errors", () => {
		const failure = { source: "openai", kind: "upstream_4xx", errorCount: 3 };
		expect(mainFailureLabel({ ...failure, status: 429 })).toBe(
			"most errors in hours with failed checks: 429 from OpenAI moderation (3)",
		);
		expect(mainFailureLabel({ ...failure, kind: "timeout", status: 0 })).toBe(
			"most errors in hours with failed checks: timeout from OpenAI moderation (3)",
		);
	});
});
