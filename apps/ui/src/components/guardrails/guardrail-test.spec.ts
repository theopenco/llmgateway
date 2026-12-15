import { describe, expect, it } from "vitest";

import {
	guardrailActionLabel,
	isDeepEqual,
	summarizeGuardrailTest,
} from "./guardrail-test";

describe("summarizeGuardrailTest", () => {
	it("reports unchecked text when no rule ran", () => {
		const summary = summarizeGuardrailTest({
			blocked: false,
			rulesChecked: 0,
			violations: [],
		});
		expect(summary.outcome).toBe("unchecked");
		expect(summary.classifierNote).toBeNull();
	});

	it("reports a block before any other finding", () => {
		const summary = summarizeGuardrailTest({
			blocked: true,
			rulesChecked: 3,
			violations: [{ action: "redact" }, { action: "block" }],
		});
		expect(summary.outcome).toBe("blocked");
		expect(summary.description).toContain("3 rules checked");
	});

	it("counts redactions and warnings, treating allow as a warning", () => {
		const summary = summarizeGuardrailTest({
			blocked: false,
			rulesChecked: 1,
			violations: [
				{ action: "redact" },
				{ action: "warn" },
				{ action: "allow" },
			],
		});
		expect(summary.outcome).toBe("flagged");
		expect(summary.description).toContain("1 redaction and 2 warnings");
		expect(summary.description).toContain("1 rule checked");
	});

	it("passes clean text", () => {
		expect(
			summarizeGuardrailTest({
				blocked: false,
				rulesChecked: 2,
				violations: [],
			}).outcome,
		).toBe("passed");
	});

	it("notes skipped and failed classifier checks", () => {
		expect(
			summarizeGuardrailTest({
				blocked: false,
				rulesChecked: 2,
				violations: [],
				classifier: { questions: 1, skipped: true },
			}).classifierNote,
		).toBe(
			"1 ML classifier check skipped. Classifier rules run only on gateway requests.",
		);
		expect(
			summarizeGuardrailTest({
				blocked: false,
				rulesChecked: 2,
				violations: [],
				classifier: { questions: 2, error: "timeout" },
			}).classifierNote,
		).toBe("The ML classifier check failed: timeout");
		expect(
			summarizeGuardrailTest({
				blocked: false,
				rulesChecked: 2,
				violations: [],
				classifier: { questions: 0, skipped: true },
			}).classifierNote,
		).toBeNull();
	});
});

describe("guardrailActionLabel", () => {
	it("shows allow as warn", () => {
		expect(guardrailActionLabel("allow")).toBe("warn");
		expect(guardrailActionLabel("block")).toBe("block");
	});
});

describe("isDeepEqual", () => {
	it("ignores key order and undefined keys", () => {
		expect(
			isDeepEqual(
				{ a: 1, b: { c: [1, 2], d: undefined } },
				{ b: { c: [1, 2] }, a: 1 },
			),
		).toBe(true);
	});

	it("detects changed values and array order", () => {
		expect(isDeepEqual({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
		expect(
			isDeepEqual({ a: { enabled: true } }, { a: { enabled: false } }),
		).toBe(false);
		expect(isDeepEqual({ a: 1 }, { a: 1, b: false })).toBe(false);
		expect(isDeepEqual([], {})).toBe(false);
	});
});
